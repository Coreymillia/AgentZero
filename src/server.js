const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const Busboy = require('busboy');
const WebSocket = require('ws');
const pty = require('node-pty');

const ROOT = path.resolve(process.env.AGENTZERO_WORKSPACE || path.join(process.cwd(), 'workspace'));
const PORT = Number(process.env.PORT || 3000);
const PI_COMMAND = process.env.PI_COMMAND || 'pi';
const PI_ARGS = (process.env.PI_ARGS || '').trim() ? process.env.PI_ARGS.trim().split(/\s+/) : [];
const PI_CWD = path.resolve(process.env.PI_CWD || ROOT);

const TERMINAL_BUFFER_LIMIT = 64 * 1024;
let sharedShell = null;
let terminalBuffer = '';
const terminalClients = new Set();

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

function htmlPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentZero</title>
  <link rel="stylesheet" href="/vendor/xterm.css" />
  <link rel="stylesheet" href="/app.css" />
</head>
<body>
  <header class="topbar">
    <div>
      <h1>AgentZero</h1>
      <p>Pi terminal + browser mirror + file transfer</p>
    </div>
    <div class="status-group">
      <button id="follow-live" class="follow-btn" type="button">Follow Live</button>
      <div id="status" class="status">Connecting…</div>
    </div>
  </header>
  <div class="browser-banner">
    <span>Optional browser mirror:</span>
    <a id="mirror-url" href="#" target="_blank" rel="noreferrer"></a>
    <span class="banner-note">Pi is already running in the shared session.</span>
  </div>
  <main class="layout">
    <section class="panel terminal-panel">
      <div class="panel-header">
        <h2>Terminal</h2>
        <div class="hint">Pi starts automatically and mirrors to the browser</div>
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
          <button id="refresh">Refresh</button>
        </div>
      </div>
      <div class="path-row">
        <span>Workspace:</span>
        <code id="workspace"></code>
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

function broadcastTerminal(payload) {
  const message = JSON.stringify(payload);
  for (const ws of terminalClients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(message);
    }
  }
}

function writeTerminalOutput(data) {
  appendTerminalBuffer(data);
  if (process.stdout.writable) {
    process.stdout.write(data);
  }
  broadcastTerminal({ type: 'output', data });
}

function startPiSession() {
  if (sharedShell) return sharedShell;
  try {
    sharedShell = pty.spawn(PI_COMMAND, PI_ARGS, {
      name: 'xterm-256color',
      cols: 120,
      rows: 32,
      cwd: PI_CWD,
      env: process.env,
    });
  } catch (err) {
    const message = `\r\n[failed to start ${PI_COMMAND}: ${err.message}]\r\n`;
    appendTerminalBuffer(message);
    if (process.stdout.writable) {
      process.stdout.write(message);
    }
    broadcastTerminal({ type: 'error', message: err.message });
    return null;
  }

  sharedShell.onData(writeTerminalOutput);
  sharedShell.onExit(({ exitCode, signal }) => {
    const message = `\r\n[process exited: ${exitCode ?? 'unknown'}${signal ? `, signal ${signal}` : ''}]\r\n`;
    appendTerminalBuffer(message);
    if (process.stdout.writable) {
      process.stdout.write(message);
    }
    broadcastTerminal({ type: 'exit', exitCode, signal });
    sharedShell = null;
  });

  return sharedShell;
}

function attachStdinMirror() {
  if (!process.stdin.isTTY) return;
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

function createTerminalSocket(ws) {
  terminalClients.add(ws);
  if (terminalBuffer) {
    ws.send(JSON.stringify({ type: 'output', data: terminalBuffer }));
  }

  if (!sharedShell) {
    startPiSession();
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'input' && typeof msg.data === 'string') {
        sharedShell?.write(msg.data);
      } else if (msg.type === 'resize') {
        const cols = Math.max(20, Number(msg.cols) || 120);
        const rows = Math.max(5, Number(msg.rows) || 32);
        sharedShell?.resize(cols, rows);
      }
    } catch {
      // Ignore malformed messages.
    }
  });

  ws.on('close', () => {
    terminalClients.delete(ws);
  });
}

async function main() {
  ensureRoot();
  startPiSession();
  attachStdinMirror();

  const publicDir = path.join(__dirname, '..', 'public');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      return serveText(res, 200, htmlPage(), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/app.js') {
      return serveFile(res, path.join(publicDir, 'app.js'), 'application/javascript; charset=utf-8');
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
        piCommand: PI_COMMAND,
        piArgs: PI_ARGS,
        piCwd: PI_CWD,
      });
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
  wss.on('connection', createTerminalSocket);

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/ws/terminal') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
      return;
    }
    socket.destroy();
  });

  server.listen(PORT, () => {
    const mirrorUrl = `http://127.0.0.1:${PORT}/`;
    const notice = [
      '',
      `[AgentZero] Browser mirror: ${mirrorUrl}`,
      '[AgentZero] Open this URL in any browser on the device or network.',
      '[AgentZero] Pi is already running in the shared terminal session.',
      '',
    ].join('\r\n');
    appendTerminalBuffer(notice);
    if (process.stdout.writable) {
      process.stdout.write(notice);
    }
    broadcastTerminal({ type: 'output', data: notice });
    console.log(`AgentZero listening on http://localhost:${PORT}`);
    console.log(`Workspace: ${ROOT}`);
    console.log(`Pi command: ${PI_COMMAND} ${PI_ARGS.join(' ')}`.trim());
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
