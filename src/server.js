const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const Busboy = require('busboy');
const WebSocket = require('ws');
const pty = require('node-pty');
const { startDeviceUi } = require('./device-ui');

const ROOT = path.resolve(process.env.AGENTZERO_WORKSPACE || path.join(process.cwd(), 'workspace'));
const PORT = Number(process.env.PORT || 3000);
const PI_COMMAND = process.env.PI_COMMAND || 'pi';
const PI_ARGS = (process.env.PI_ARGS || '').trim() ? process.env.PI_ARGS.trim().split(/\s+/) : [];
const PI_CWD = path.resolve(process.env.PI_CWD || ROOT);

const TERMINAL_BUFFER_LIMIT = 64 * 1024;
let sharedShell = null;
let terminalBuffer = '';
const terminalClients = new Set();
const browserClients = new Set();
const deviceClients = new Set();
const sessionState = {
  launchDir: PI_CWD,
  mirrorUrl: '',
  deviceUrl: '',
  piRunning: false,
  screenMode: 'input',
};
let pendingRestart = false;
let deviceUi = null;

function ensureRoot() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.mkdirSync(PI_CWD, { recursive: true });
}

function safeResolve(base, rel = '') {
  const resolved = path.resolve(base, rel || '.');
  const normalizedBase = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
  if (resolved !== base && !resolved.startsWith(normalizedBase)) {
    throw new Error('Path escapes workspace');
  }
  return resolved;
}

async function listDirectory(relPath = '') {
  const dir = safeResolve(ROOT, relPath);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const statPromises = entries.map(async (entry) => {
    const abs = path.join(dir, entry.name);
    const stat = await fsp.stat(abs);
    return {
      name: entry.name,
      type: entry.isDirectory() ? 'directory' : 'file',
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      path: path.relative(ROOT, abs).split(path.sep).join('/'),
    };
  });
  return Promise.all(statPromises);
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data, null, 2));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveText(res, status, text, contentType = 'text/plain; charset=utf-8') {
  const body = Buffer.from(text);
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function serveFile(res, filePath, contentType) {
  try {
    const stat = fs.statSync(filePath);
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': stat.size,
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    serveText(res, 404, 'Not found');
  }
}

function devicePage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentZero</title>
  <link rel="stylesheet" href="/vendor/xterm.css" />
  <link rel="stylesheet" href="/app.css" />
</head>
<body class="device-layout">
  <div id="typed-preview" class="device-typed-preview" aria-live="polite">pi&gt; </div>
  <header class="device-header">
    <div class="title-block">
      <h1>AgentZero</h1>
      <p>Device-first terminal</p>
      <div class="path-row compact">
        <span>cwd:</span>
        <code id="workspace"></code>
      </div>
      <div class="path-row compact">
        <span>launch:</span>
        <code id="launch-dir"></code>
      </div>
    </div>
    <div class="status-group">
      <div id="status" class="status">Connecting…</div>
      <a id="mirror-url" href="#" target="_blank" rel="noreferrer"></a>
    </div>
  </header>
  <section class="device-input-bar" aria-label="command input">
    <span class="device-prompt">pi&gt;</span>
    <input id="device-input" class="device-input" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" autofocus />
    <button id="device-send" type="button">Send</button>
    <button id="device-chdir" type="button">Dir</button>
  </section>
  <main class="device-shell">
    <div id="device-output" class="device-output"></div>
  </main>
  <script src="/vendor/xterm.js"></script>
  <script src="/vendor/xterm-addon-fit.js"></script>
  <script src="/device.js"></script>
</body>
</html>`;
}

function mirrorPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentZero Mirror</title>
  <link rel="stylesheet" href="/vendor/xterm.css" />
  <link rel="stylesheet" href="/app.css" />
</head>
<body class="browser-layout">
  <header class="topbar">
    <div class="title-block">
      <h1>AgentZero</h1>
      <p>Optional browser mirror</p>
      <div class="path-row compact">
        <span>cwd:</span>
        <code id="workspace"></code>
      </div>
    </div>
    <div class="status-group">
      <button id="follow-live" class="follow-btn" type="button">Follow Live</button>
      <div id="status" class="status">Connecting…</div>
    </div>
  </header>
  <div class="browser-banner">
    <span>Mirror:</span>
    <a id="mirror-url" href="#" target="_blank" rel="noreferrer"></a>
  </div>
  <main class="layout">
    <section class="panel terminal-panel">
      <div class="panel-header">
        <h2>Terminal</h2>
        <div class="hint">Mirror of the same live Pi session</div>
      </div>
      <div id="terminal"></div>
    </section>
    <section class="panel files-panel">
      <div class="panel-header">
        <h2>Files</h2>
        <div class="actions">
          <label class="upload-btn">
            Upload
            <input id="upload" type="file" multiple />
          </label>
          <button id="refresh" type="button">Refresh</button>
        </div>
      </div>
      <div class="path-row files-path-row">
        <span>Workspace:</span>
        <code id="files-path"></code>
      </div>
      <ul id="files" class="files"></ul>
    </section>
  </main>
  <script src="/vendor/xterm.js"></script>
  <script src="/vendor/xterm-addon-fit.js"></script>
  <script src="/app.js"></script>
</body>
</html>`;
}

async function handleUpload(req, res, query) {
  const targetRel = query.get('path') || '';
  const targetDir = safeResolve(ROOT, targetRel);
  await fsp.mkdir(targetDir, { recursive: true });

  const busboy = Busboy({ headers: req.headers, limits: { fileSize: 1024 * 1024 * 1024 } });
  const files = [];
  const errors = [];

  busboy.on('file', (fieldname, file, info) => {
    const filename = path.basename(info.filename || 'upload.bin');
    const targetPath = path.join(targetDir, filename);
    const out = fs.createWriteStream(targetPath);
    const entry = { fieldname, filename, path: path.relative(ROOT, targetPath).split(path.sep).join('/') };
    files.push(entry);
    file.on('limit', () => {
      errors.push(`File too large: ${filename}`);
      out.destroy(new Error('File too large'));
    });
    file.pipe(out);
  });

  busboy.on('error', (err) => {
    errors.push(err.message);
  });

  busboy.on('finish', () => {
    if (errors.length) {
      sendJson(res, 400, { ok: false, errors });
      return;
    }
    sendJson(res, 200, { ok: true, files });
  });

  req.pipe(busboy);
}

function appendTerminalBuffer(data) {
  terminalBuffer += data;
  if (terminalBuffer.length > TERMINAL_BUFFER_LIMIT) {
    terminalBuffer = terminalBuffer.slice(-TERMINAL_BUFFER_LIMIT);
  }
}

function broadcastToClients(clients, payload) {
  const message = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  }
}

function broadcastTerminal(payload) {
  broadcastToClients(terminalClients, payload);
}

function broadcastSessionState() {
  broadcastToClients(terminalClients, { type: 'state', data: getSessionState() });
}

function writeTerminalOutput(data) {
  appendTerminalBuffer(data);
  if (deviceUi && typeof deviceUi.appendOutput === 'function') {
    deviceUi.appendOutput(data);
  } else if (process.stdout.writable) {
    process.stdout.write(data);
  }
  broadcastTerminal({ type: 'output', data });
}

function getSessionState() {
  return {
    launchDir: sessionState.launchDir,
    mirrorUrl: sessionState.mirrorUrl,
    deviceUrl: sessionState.deviceUrl,
    piRunning: sessionState.piRunning,
    screenMode: sessionState.screenMode,
    piCommand: PI_COMMAND,
    piArgs: PI_ARGS,
    bufferSize: terminalBuffer.length,
  };
}

function setLaunchDir(nextDir) {
  const resolved = safeResolve(ROOT, nextDir || '.');
  fs.mkdirSync(resolved, { recursive: true });
  sessionState.launchDir = resolved;
  deviceUi?.setCwd?.(resolved);
  broadcastSessionState();
  return resolved;
}

function replayTerminalBuffer(ws) {
  if (!terminalBuffer || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'output', data: terminalBuffer }));
}

function sendSessionState(ws) {
  if (ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: 'state', data: getSessionState() }));
}

function startPiSession() {
  if (sharedShell) return sharedShell;
  try {
    sharedShell = pty.spawn(PI_COMMAND, PI_ARGS, {
      name: 'xterm-256color',
      cols: 120,
      rows: 32,
      cwd: sessionState.launchDir,
      env: process.env,
    });
    sessionState.piRunning = true;
    broadcastSessionState();
    if (deviceUi?.setStatus) {
      deviceUi.setStatus('Running', 'ok');
      deviceUi.setCwd(sessionState.launchDir);
    }
  } catch (err) {
    const message = `\r\n[failed to start ${PI_COMMAND}: ${err.message}]\r\n`;
    appendTerminalBuffer(message);
    if (deviceUi && typeof deviceUi.appendOutput === 'function') {
      deviceUi.appendOutput(message);
      deviceUi.setStatus?.('Failed to start', 'bad');
    } else if (process.stdout.writable) {
      process.stdout.write(message);
    }
    broadcastTerminal({ type: 'error', message: err.message });
    sessionState.piRunning = false;
    broadcastSessionState();
    return null;
  }

  sharedShell.onData(writeTerminalOutput);
  sharedShell.onExit(({ exitCode, signal }) => {
    const message = `\r\n[process exited: ${exitCode ?? 'unknown'}${signal ? `, signal ${signal}` : ''}]\r\n`;
    appendTerminalBuffer(message);
    if (deviceUi && typeof deviceUi.appendOutput === 'function') {
      deviceUi.appendOutput(message);
      deviceUi.setStatus?.('Exited', 'bad');
    } else if (process.stdout.writable) {
      process.stdout.write(message);
    }
    broadcastTerminal({ type: 'exit', exitCode, signal });
    sharedShell = null;
    sessionState.piRunning = false;
    broadcastSessionState();
    if (pendingRestart) {
      pendingRestart = false;
      startPiSession();
    }
  });

  return sharedShell;
}

function restartPiSession() {
  pendingRestart = true;
  if (sharedShell) {
    try {
      sharedShell.kill();
    } catch {
      // ignore kill errors
    }
  } else {
    pendingRestart = false;
    startPiSession();
  }
}

function handleSharedInput(data) {
  if (!sharedShell) {
    startPiSession();
  }
  sharedShell?.write(data);
}

function handleSharedResize(cols, rows) {
  if (sharedShell) {
    sharedShell.resize(cols, rows);
  }
}

function startDeviceInterface() {
  if (!process.stdout.isTTY || deviceUi) return deviceUi;
  deviceUi = startDeviceUi({
    cwd: sessionState.launchDir,
    onSubmit: (line) => {
      if (!sharedShell) {
        startPiSession();
      }
      sharedShell?.write(`${line}\r`);
    },
    onResize: (cols, rows) => {
      handleSharedResize(cols, Math.max(5, rows - 2));
    },
    onExit: () => {},
  });
  return deviceUi;
}

function attachStdinMirror() {
  if (!process.stdin.isTTY || deviceUi) return;
  if (typeof process.stdin.setRawMode === 'function') {
    process.stdin.setRawMode(true);
  }
  process.stdin.resume();
  process.stdin.on('data', (chunk) => {
    if (sharedShell) {
      sharedShell.write(chunk.toString('utf8'));
    }
  });
}

async function handleDownload(req, res, query) {
  const rel = query.get('path');
  if (!rel) return serveText(res, 400, 'Missing path');
  const filePath = safeResolve(ROOT, rel);
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) return serveText(res, 400, 'Not a file');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${path.basename(filePath)}"`,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

function createBrowserSocket(ws) {
  terminalClients.add(ws);
  browserClients.add(ws);

  if (!sharedShell) {
    startPiSession();
  }

  sendSessionState(ws);
  replayTerminalBuffer(ws);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'input' && typeof msg.data === 'string') {
        handleSharedInput(msg.data);
      } else if (msg.type === 'resize') {
        const cols = Math.max(20, Number(msg.cols) || 120);
        const rows = Math.max(5, Number(msg.rows) || 32);
        handleSharedResize(cols, rows);
      }
    } catch {
      // ignore malformed
    }
  });

  ws.on('close', () => {
    terminalClients.delete(ws);
    browserClients.delete(ws);
  });
}

function createDeviceSocket(ws) {
  terminalClients.add(ws);
  deviceClients.add(ws);

  if (!sharedShell) {
    startPiSession();
  }

  sendSessionState(ws);
  replayTerminalBuffer(ws);

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'submit' && typeof msg.data === 'string') {
        handleSharedInput(msg.data);
      } else if (msg.type === 'set-dir' && typeof msg.data === 'string') {
        setLaunchDir(msg.data);
      } else if (msg.type === 'start') {
        startPiSession();
      } else if (msg.type === 'restart') {
        restartPiSession();
      } else if (msg.type === 'resize') {
        const cols = Math.max(20, Number(msg.cols) || 80);
        const rows = Math.max(5, Number(msg.rows) || 24);
        handleSharedResize(cols, rows);
      }
    } catch {
      // ignore malformed
    }
  });

  ws.on('close', () => {
    terminalClients.delete(ws);
    deviceClients.delete(ws);
  });
}

async function main() {
  ensureRoot();
  startDeviceInterface();
  startPiSession();
  attachStdinMirror();

  const publicDir = path.join(__dirname, '..', 'public');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      return serveText(res, 200, mirrorPage(), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/device') {
      return serveText(res, 200, devicePage(), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/mirror') {
      return serveText(res, 200, mirrorPage(), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/app.js') {
      return serveFile(res, path.join(publicDir, 'app.js'), 'application/javascript; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/device.js') {
      return serveFile(res, path.join(publicDir, 'device.js'), 'application/javascript; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/app.css') {
      return serveFile(res, path.join(publicDir, 'app.css'), 'text/css; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname.startsWith('/vendor/')) {
      try {
        const vendorRel = url.pathname.replace(/^\/+/, '');
        const vendorPath = safeResolve(publicDir, vendorRel);
        const ext = path.extname(vendorPath).toLowerCase();
        const types = {
          '.css': 'text/css; charset=utf-8',
          '.js': 'application/javascript; charset=utf-8',
          '.map': 'application/json; charset=utf-8',
        };
        const contentType = types[ext] || 'application/octet-stream';
        return serveFile(res, vendorPath, contentType);
      } catch (err) {
        return serveText(res, 404, err.message || 'Not found');
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/config') {
      return sendJson(res, 200, {
        workspace: ROOT,
        launchDir: sessionState.launchDir,
        mirrorUrl: sessionState.mirrorUrl,
        deviceUrl: sessionState.deviceUrl,
        piCommand: PI_COMMAND,
        piArgs: PI_ARGS,
        piCwd: PI_CWD,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/session') {
      return sendJson(res, 200, getSessionState());
    }

    if (req.method === 'GET' && url.pathname === '/api/files') {
      try {
        const relPath = url.searchParams.get('path') || '';
        const files = await listDirectory(relPath);
        return sendJson(res, 200, { ok: true, path: relPath, files });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/upload') {
      try {
        return handleUpload(req, res, url.searchParams);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/download') {
      try {
        return handleDownload(req, res, url.searchParams);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'GET' && url.pathname === '/health') {
      return serveText(res, 200, 'ok');
    }

    return serveText(res, 404, 'Not found');
  });

  const wss = new WebSocket.Server({ noServer: true });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/ws/browser') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        createBrowserSocket(ws);
      });
      return;
    }
    if (url.pathname === '/ws/device') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        createDeviceSocket(ws);
      });
      return;
    }
    if (url.pathname === '/ws/terminal') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        createBrowserSocket(ws);
      });
      return;
    }
    socket.destroy();
  });

  server.listen(PORT, () => {
    const advertisedHost = process.env.AGENTZERO_PUBLIC_URL
      ? (() => {
          try {
            return new URL(process.env.AGENTZERO_PUBLIC_URL).host;
          } catch {
            return process.env.AGENTZERO_PUBLIC_URL.replace(/^https?:\/\//, '');
          }
        })()
      : (() => {
          const interfaces = os.networkInterfaces();
          for (const entries of Object.values(interfaces)) {
            for (const iface of entries || []) {
              if (iface && iface.family === 'IPv4' && !iface.internal) {
                return `${iface.address}:${PORT}`;
              }
            }
          }
          return `127.0.0.1:${PORT}`;
        })();
    sessionState.deviceUrl = `http://${advertisedHost}/`;
    sessionState.mirrorUrl = `http://${advertisedHost}/mirror`;
    const notice = [
      '',
      `[AgentZero] Device UI: ${sessionState.deviceUrl}`,
      `[AgentZero] Browser mirror: ${sessionState.mirrorUrl}`,
      '[AgentZero] Browser mirror is optional.',
      '[AgentZero] Pi is already running in the shared terminal session.',
      '',
    ].join('\r\n');
    appendTerminalBuffer(notice);
    if (deviceUi?.appendOutput) {
      deviceUi.appendOutput(notice);
    } else if (process.stdout.writable) {
      process.stdout.write(notice);
    }
    broadcastTerminal({ type: 'output', data: notice });
    broadcastSessionState();
    console.log(`AgentZero listening on http://localhost:${PORT}`);
    console.log(`Workspace: ${ROOT}`);
    console.log(`Pi command: ${PI_COMMAND} ${PI_ARGS.join(' ')}`.trim());
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
