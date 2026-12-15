const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const Busboy = require('busboy');
const WebSocket = require('ws');
const pty = require('node-pty');

const { DeviceUi } = require('./device-ui');
const { readSessionBlocks, readSessionTranscript, renderTranscriptView, resolveActiveSession } = require('./transcript');

const ROOT = path.resolve(process.env.AGENTZERO_WORKSPACE || path.join(process.cwd(), 'workspace'));
const PORT = Number(process.env.PORT || 3000);
const PI_COMMAND = process.env.PI_COMMAND || 'pi';
const PI_ARGS = (process.env.PI_ARGS || '').trim() ? process.env.PI_ARGS.trim().split(/\s+/) : [];
const PI_CWD = path.resolve(process.env.PI_CWD || ROOT);

const TERMINAL_BUFFER_LIMIT = 64 * 1024;
const DEVICE_STATE_PATH = path.join(ROOT, '.agentzero', 'device-state.json');
const SESSION_REPORT_PATH = path.join(ROOT, '.agentzero', 'active-session.json');
const SESSION_REPORT_EXTENSION = path.join(__dirname, 'session-report.mjs');
const PI_SETTINGS_PATH = path.join(process.env.HOME || process.cwd(), '.pi', 'agent', 'settings.json');
const AGENTZERO_UPDATE_COMMAND = process.env.AGENTZERO_UPDATE_COMMAND || '/usr/share/APPLaunch/bin/agentzero-update';
let sharedShell = null;
let terminalBuffer = '';
let deviceInputBuffer = '';
let deviceMode = 'chat';
let deviceAuthProvider = process.env.PI_AUTH_PROVIDER || 'openai';
let browserEnabled = process.env.AGENTZERO_BROWSER === '1';
let piDefaultProvider = process.env.PI_PROVIDER || '';
let piDefaultModel = process.env.PI_MODEL || '';
let loginInFlight = false;
let updateInFlight = false;
const terminalClients = new Set();
const deviceUi = new DeviceUi();
function detectTerminalSize() {
  const envCols = Number(process.env.AGENTZERO_TERMINAL_COLS);
  const envRows = Number(process.env.AGENTZERO_TERMINAL_ROWS);
  const stdoutCols = process.stdout.isTTY ? Number(process.stdout.columns) : 0;
  const stdoutRows = process.stdout.isTTY ? Number(process.stdout.rows) : 0;
  const cols = Number.isFinite(envCols) && envCols >= 20
    ? Math.floor(envCols)
    : (Number.isFinite(stdoutCols) && stdoutCols >= 20 ? Math.floor(stdoutCols) : 45);
  const rows = Number.isFinite(envRows) && envRows >= 5
    ? Math.floor(envRows)
    : (Number.isFinite(stdoutRows) && stdoutRows >= 5 ? Math.floor(stdoutRows) : 10);
  return { cols, rows };
}

const initialTerminalSize = detectTerminalSize();
let TERMINAL_COLS = initialTerminalSize.cols;
let TERMINAL_ROWS = initialTerminalSize.rows;
let transcriptViewerActive = false;
let transcriptLines = [];
let transcriptScrollTop = 0;
let transcriptFollowBottom = true;
let transcriptSessionFile = '';
let transcriptLastMtimeMs = -1;
let transcriptLastSize = -1;
let transcriptRefreshTimer = null;
let transcriptKeyBuffer = '';
let browserTranscriptCache = {
  session: '',
  mtimeMs: -1,
  size: -1,
  blocks: [],
};

function logAgentZero(message) {
  const line = `[agentzero] ${message}`;
  if (process.stderr.writable) {
    process.stderr.write(`${line}\n`);
  }
}

process.on('uncaughtException', (err) => {
  logAgentZero(`uncaughtException: ${err.stack || err.message}`);
  process.exitCode = 1;
});

process.on('unhandledRejection', (reason) => {
  const text = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  logAgentZero(`unhandledRejection: ${text}`);
  process.exitCode = 1;
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  process.on(signal, () => {
    logAgentZero(`received ${signal}`);
    process.exit(code);
  });
}

process.on('exit', (code) => {
  logAgentZero(`exit ${code}`);
});

function ensureRoot() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.mkdirSync(PI_CWD, { recursive: true });
}

function loadDeviceState() {
  try {
    const raw = fs.readFileSync(DEVICE_STATE_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.authProvider === 'string' && parsed.authProvider) {
      deviceAuthProvider = parsed.authProvider;
    }
    if (parsed && typeof parsed.browserEnabled === 'boolean') {
      browserEnabled = parsed.browserEnabled;
    }
    if (parsed && typeof parsed.piDefaultProvider === 'string' && parsed.piDefaultProvider) {
      piDefaultProvider = parsed.piDefaultProvider;
    }
    if (parsed && typeof parsed.piDefaultModel === 'string' && parsed.piDefaultModel) {
      piDefaultModel = parsed.piDefaultModel;
    }
  } catch {
    // No saved device state yet.
  }
}

function writeStateFile(filePath, text) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(directory, 0o700);
  } catch {
    // Best effort on filesystems that do not support chmod.
  }
  const tempPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, text, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

function saveDeviceState() {
  writeStateFile(
    DEVICE_STATE_PATH,
    `${JSON.stringify({
      authProvider: deviceAuthProvider,
      browserEnabled,
      piDefaultProvider,
      piDefaultModel,
    }, null, 2)}\n`,
  );
}

function refreshPiSettingsState() {
  try {
    const raw = fs.readFileSync(PI_SETTINGS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.defaultProvider === 'string' && parsed.defaultProvider) {
      piDefaultProvider = parsed.defaultProvider;
    }
    if (parsed && typeof parsed.defaultModel === 'string' && parsed.defaultModel) {
      piDefaultModel = parsed.defaultModel;
    }
  } catch {
    // No saved Pi settings yet.
  }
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

function sendJson(res, status, data, extraHeaders = {}) {
  const body = Buffer.from(JSON.stringify(data, null, 2));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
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
    <div class="title-block">
      <h1>AgentZero</h1>
      <p>Live terminal viewport · no refresh needed</p>
      <div class="path-row compact">
        <span>cwd:</span>
        <code id="workspace"></code>
      </div>
      <div class="path-row compact">
        <span>model:</span>
        <code id="pi-model"></code>
      </div>
      <div class="path-row compact">
        <span>provider:</span>
        <code id="pi-provider"></code>
      </div>
    </div>
    <div class="status-group">
      <button id="follow-live" class="follow-btn" type="button" aria-pressed="false">Pause</button>
      <div id="status" class="status">Connecting…</div>
    </div>
  </header>
  <div class="browser-banner">
    <span>Live browser terminal:</span>
    <a id="mirror-url" href="#" target="_blank" rel="noreferrer"></a>
    <span class="banner-note">Browser input goes to the shared session; hardware input stays independent.</span>
  </div>
  <main class="layout">
    <section class="panel terminal-panel">
      <div class="panel-header">
        <h2>Terminal</h2>
        <div class="hint" id="modeHint">Live</div>
      </div>
      <div id="terminal" aria-label="AgentZero terminal viewport"></div>
    </section>
    <section class="panel transcript-panel">
      <div class="panel-header">
        <h2>Transcript</h2>
        <div class="transcript-tools">
          <span id="transcript-status" class="hint">Loading…</span>
          <button id="transcript-follow" class="follow-btn" type="button" aria-pressed="false">Pause</button>
        </div>
      </div>
      <div id="transcript" class="transcript-body" aria-label="Session transcript" tabindex="0"></div>
    </section>
  </main>
  <script src="/vendor/xterm.js"></script>
  <script src="/vendor/xterm-addon-fit.js"></script>
  <script src="/app.js"></script>
</body>
</html>`;
}

function browserDisabledPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentZero browser disabled</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, sans-serif; }
    html, body { margin: 0; min-height: 100%; background: #080b10; color: #d8e4ff; }
    body { display: grid; place-items: center; padding: 24px; }
    .card { max-width: 560px; border: 1px solid #27364c; border-radius: 16px; padding: 20px; background: #0f1620; }
    h1 { margin: 0 0 12px; font-size: 20px; }
    p { margin: 0 0 12px; line-height: 1.45; color: #b8c7e6; }
    code { display: inline-block; margin: 4px 0 0; padding: 6px 10px; border-radius: 8px; background: #121b29; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Browser helper is off</h1>
    <p>AgentZero is running in device/CLI mode. Press <code>Ctrl+B</code> on the device to toggle the browser helper back on.</p>
    <p>The browser is optional and stays disabled until you explicitly turn it on.</p>
  </div>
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

function stripTerminalNoise(text) {
  return String(text)
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\x1B[@-_]/g, '');
}

function writeTerminalOutput(data) {
  appendTerminalBuffer(data);
  const clean = stripTerminalNoise(data);
  if (clean.trim()) {
    deviceUi.appendOutput(clean);
  }
  if (process.stdout.writable && !transcriptViewerActive) {
    process.stdout.write(data);
  }
  broadcastTerminal({ type: 'output', data });
}

function enterLoginMode() {
  deviceMode = 'login';
  deviceInputBuffer = '';
  deviceUi.setMode('login');
  deviceUi.setInputPlaceholder(`API key for ${deviceAuthProvider}`);
  deviceUi.setInputText('');
  deviceUi.setStatus(`Enter API key for ${deviceAuthProvider}`);
  deviceUi.appendOutput(`[login] Enter API key for ${deviceAuthProvider} and press Enter.`);
}

function leaveLoginMode(saved) {
  deviceMode = 'chat';
  deviceUi.setMode('chat');
  deviceUi.setInputPlaceholder('');
  deviceUi.clearInputText();
  if (saved) {
    try {
      saveDeviceState();
      deviceUi.setStatus(`Login saved for ${deviceAuthProvider}`);
    } catch (err) {
      deviceUi.setStatus('Save failed');
      deviceUi.appendOutput(`[login] Could not save auth state: ${err.message}`);
    }
  } else {
    deviceUi.setStatus('Login cancelled');
  }
}

function showAuthState() {
  const lines = [
    `[auth] provider: ${deviceAuthProvider}`,
    `[auth] mode: ${deviceMode}`,
    `[auth] login in flight: ${loginInFlight ? 'yes' : 'no'}`,
    `[auth] browser helper: ${browserEnabled ? 'on' : 'off'}`,
  ];
  deviceUi.appendOutput(lines.join('\n'));
  deviceUi.setStatus(`Auth state shown for ${deviceAuthProvider}`);
}

function setAuthProvider(provider) {
  const next = provider ? String(provider).trim() : '';
  if (!next) {
    return false;
  }
  deviceAuthProvider = next;
  try {
    saveDeviceState();
  } catch {
    // Keep running even if the save fails.
  }
  deviceUi.setStatus(`Auth provider set to ${deviceAuthProvider}`);
  deviceUi.appendOutput(`[auth] provider set to ${deviceAuthProvider}`);
  return true;
}

function toggleBrowserHelper() {
  browserEnabled = !browserEnabled;
  try {
    saveDeviceState();
  } catch {
    // Ignore save errors here; the toggle still applies in memory.
  }
  const state = browserEnabled ? 'enabled' : 'disabled';
  deviceUi.appendOutput(`[browser] helper ${state}.`);
  deviceUi.setStatus(`Browser helper ${state}`);
}

async function runAgentZeroUpdate(args = ['--check']) {
  return new Promise((resolve) => {
    if (updateInFlight) {
      resolve({ exitCode: 1, signal: null });
      return;
    }

    updateInFlight = true;
    deviceUi.setStatus('Checking AgentZero update');
    deviceUi.appendOutput(`[update] Running ${AGENTZERO_UPDATE_COMMAND} ${args.join(' ')}...`);

    try {
      const updateShell = pty.spawn(AGENTZERO_UPDATE_COMMAND, args, {
        name: 'xterm-256color',
        cols: TERMINAL_COLS,
        rows: TERMINAL_ROWS,
        cwd: PI_CWD,
        env: process.env,
      });

      updateShell.onData((data) => {
        writeTerminalOutput(data);
      });

      updateShell.onExit(({ exitCode, signal }) => {
        updateInFlight = false;
        deviceUi.setStatus((exitCode ?? 1) === 0 ? 'AgentZero update check finished' : 'AgentZero update failed');
        resolve({ exitCode, signal });
      });
    } catch (err) {
      updateInFlight = false;
      deviceUi.appendOutput(`[update] ${err.message}`);
      deviceUi.setStatus('AgentZero update failed');
      resolve({ exitCode: 1, signal: null });
    }
  });
}

async function runAuthLogin(provider, secret) {
  return new Promise((resolve) => {
    let finished = false;
    let secretSent = false;
    const authShell = pty.spawn(PI_COMMAND, ['auth', 'login', provider, '--api-key'], {
      name: 'xterm-256color',
      cols: TERMINAL_COLS,
      rows: TERMINAL_ROWS,
      cwd: PI_CWD,
      env: process.env,
    });

    const sendSecret = () => {
      if (finished || secretSent) {
        return;
      }
      secretSent = true;
      authShell.write(`${secret}\r`);
    };

    authShell.onData((data) => {
      writeTerminalOutput(data);
    });

    authShell.onExit(({ exitCode, signal }) => {
      finished = true;
      resolve({ exitCode, signal });
    });

    setTimeout(sendSecret, 100);
    setTimeout(sendSecret, 500);
  });
}

async function completeLogin(provider, secret) {
  if (loginInFlight)
    return;
  loginInFlight = true;
  deviceUi.setStatus(`Logging in to ${provider}`);
  deviceUi.appendOutput(`[login] Running auth for ${provider}...`);
  try {
    const result = await runAuthLogin(provider, secret);
    if ((result.exitCode ?? 1) === 0) {
      deviceUi.appendOutput(`[login] Saved API key for ${provider}.`);
      deviceUi.setStatus(`Login saved for ${provider}`);
    } else {
      deviceUi.appendOutput(`[login] Auth failed for ${provider}.`);
      deviceUi.setStatus(`Login failed for ${provider}`);
    }
  } finally {
    loginInFlight = false;
    deviceMode = 'chat';
    deviceUi.setMode('chat');
    deviceUi.setInputPlaceholder('');
    deviceUi.clearInputText();
  }
}

function transcriptBodyHeight() {
  return Math.max(1, TERMINAL_ROWS - 2);
}

function transcriptMaxTop() {
  return Math.max(0, transcriptLines.length - transcriptBodyHeight());
}

function getBrowserTranscript() {
  const sessionFile = resolveActiveSession(SESSION_REPORT_PATH, PI_CWD);
  if (!sessionFile) {
    browserTranscriptCache = { session: '', mtimeMs: -1, size: -1, blocks: [] };
    return browserTranscriptCache;
  }
  let stat;
  try {
    stat = fs.statSync(sessionFile);
  } catch (err) {
    return {
      session: sessionFile,
      mtimeMs: -1,
      size: -1,
      blocks: [{ style: 'error', text: `Session not readable: ${err.message}` }],
    };
  }
  if (sessionFile === browserTranscriptCache.session
      && stat.mtimeMs === browserTranscriptCache.mtimeMs
      && stat.size === browserTranscriptCache.size) {
    return browserTranscriptCache;
  }
  let blocks;
  try {
    blocks = readSessionBlocks(sessionFile);
  } catch (err) {
    blocks = [{ style: 'error', text: `Transcript error: ${err.message}` }];
  }
  browserTranscriptCache = {
    session: sessionFile,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    blocks,
  };
  return browserTranscriptCache;
}

function refreshTranscriptLines(force = false) {
  const sessionFile = resolveActiveSession(SESSION_REPORT_PATH, PI_CWD);
  if (!sessionFile) {
    transcriptSessionFile = '';
    transcriptLastMtimeMs = -1;
    transcriptLastSize = -1;
    transcriptLines = [{ text: 'No active Pi session found.', style: 'notice' }];
    return true;
  }
  let stat;
  try {
    stat = fs.statSync(sessionFile);
  } catch (err) {
    transcriptSessionFile = sessionFile;
    transcriptLastMtimeMs = -1;
    transcriptLastSize = -1;
    transcriptLines = [{ text: `Session not readable: ${err.message}`, style: 'error' }];
    return true;
  }
  if (!force
      && sessionFile === transcriptSessionFile
      && stat.mtimeMs === transcriptLastMtimeMs
      && stat.size === transcriptLastSize) {
    return false;
  }
  transcriptSessionFile = sessionFile;
  transcriptLastMtimeMs = stat.mtimeMs;
  transcriptLastSize = stat.size;
  try {
    transcriptLines = readSessionTranscript(sessionFile, TERMINAL_COLS);
    if (!transcriptLines.length) {
      transcriptLines = [{ text: 'Session has no messages yet.', style: 'notice' }];
    }
  } catch (err) {
    transcriptLines = [{ text: `Transcript error: ${err.message}`, style: 'error' }];
  }
  return true;
}

function renderTranscriptViewer(forceRefresh = false) {
  if (!transcriptViewerActive) return;
  if (forceRefresh) refreshTranscriptLines(false);
  if (transcriptFollowBottom) {
    transcriptScrollTop = transcriptMaxTop();
  }
  const view = renderTranscriptView({
    lines: transcriptLines,
    width: TERMINAL_COLS,
    height: TERMINAL_ROWS,
    scrollTop: transcriptScrollTop,
  });
  transcriptScrollTop = view.top;
  transcriptFollowBottom = transcriptScrollTop >= view.maxTop;
  if (process.stdout.writable) {
    process.stdout.write(view.text);
  }
}

function scrollTranscript(delta, page = false) {
  if (!transcriptViewerActive) return;
  const step = page ? Math.max(1, Math.floor(transcriptBodyHeight() / 2)) : 1;
  const maxTop = transcriptMaxTop();
  transcriptFollowBottom = false;
  transcriptScrollTop = Math.max(0, Math.min(maxTop, transcriptScrollTop + (delta < 0 ? -step : step)));
  if (transcriptScrollTop >= maxTop) transcriptFollowBottom = true;
  renderTranscriptViewer(false);
}

function scrollTranscriptToTop() {
  if (!transcriptViewerActive) return;
  transcriptFollowBottom = false;
  transcriptScrollTop = 0;
  renderTranscriptViewer(false);
}

function scrollTranscriptToBottom() {
  if (!transcriptViewerActive) return;
  transcriptFollowBottom = true;
  transcriptScrollTop = transcriptMaxTop();
  renderTranscriptViewer(false);
}

function handleTranscriptKeySequence(sequence) {
  const csi = sequence.match(/^\x1b\[([0-9;]*)([~A-Za-z])$/);
  if (csi) {
    const params = csi[1] ? csi[1].split(';').map(Number) : [];
    const code = params[0];
    const final = csi[2];
    if (final === '~') {
      if (code === 5) scrollTranscript(-1, true);
      else if (code === 6) scrollTranscript(1, true);
      else if (code === 1 || code === 7) scrollTranscriptToTop();
      else if (code === 4 || code === 8) scrollTranscriptToBottom();
    } else if (final === 'A') {
      scrollTranscript(-1, false);
    } else if (final === 'B') {
      scrollTranscript(1, false);
    } else if (final === 'H') {
      scrollTranscriptToTop();
    } else if (final === 'F') {
      scrollTranscriptToBottom();
    }
    return;
  }
  if (sequence === '\x1bOA') scrollTranscript(-1, false);
  else if (sequence === '\x1bOB') scrollTranscript(1, false);
  else if (sequence === '\x1bOH') scrollTranscriptToTop();
  else if (sequence === '\x1bOF') scrollTranscriptToBottom();
}

function handleTranscriptInput(text) {
  const input = transcriptKeyBuffer + text;
  transcriptKeyBuffer = '';
  let index = 0;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '\x1b') {
      if (input[index + 1] === '[') {
        let end = index + 2;
        while (end < input.length && !/[A-Za-z~]/.test(input[end])) end += 1;
        if (end >= input.length) {
          transcriptKeyBuffer = input.slice(index);
          return;
        }
        handleTranscriptKeySequence(input.slice(index, end + 1));
        index = end + 1;
        continue;
      }
      if (input[index + 1] === 'O') {
        if (index + 2 >= input.length) {
          transcriptKeyBuffer = input.slice(index);
          return;
        }
        handleTranscriptKeySequence(input.slice(index, index + 3));
        index += 3;
        continue;
      }
      closeTranscriptViewer();
      return;
    }
    if (ch === '\u0011') {
      closeTranscriptViewer();
      return;
    }
    if (ch === 'k') scrollTranscript(-1, false);
    else if (ch === 'j') scrollTranscript(1, false);
    else if (ch === 'b') scrollTranscript(-1, true);
    else if (ch === ' ') scrollTranscript(1, true);
    else if (ch === 'g') scrollTranscriptToTop();
    else if (ch === 'G') scrollTranscriptToBottom();
    index += 1;
  }
}

function forcePiRedraw() {
  if (!sharedShell) return;
  try {
    sharedShell.resize(TERMINAL_COLS, TERMINAL_ROWS);
  } catch {
    // Ignore resize errors; the signal below is the fallback.
  }
  try {
    process.kill(sharedShell.pid, 'SIGWINCH');
  } catch {
    // Pi may already have exited.
  }
}

function openTranscriptViewer() {
  if (transcriptViewerActive) return;
  transcriptViewerActive = true;
  transcriptKeyBuffer = '';
  transcriptScrollTop = 0;
  transcriptFollowBottom = true;
  transcriptSessionFile = '';
  transcriptLastMtimeMs = -1;
  transcriptLastSize = -1;
  refreshTranscriptLines(true);
  renderTranscriptViewer(false);
  if (transcriptRefreshTimer) clearInterval(transcriptRefreshTimer);
  transcriptRefreshTimer = setInterval(() => {
    if (!transcriptViewerActive) return;
    if (refreshTranscriptLines(false)) renderTranscriptViewer(false);
  }, 750);
  if (typeof transcriptRefreshTimer.unref === 'function') transcriptRefreshTimer.unref();
}

function closeTranscriptViewer() {
  if (!transcriptViewerActive) return;
  transcriptViewerActive = false;
  transcriptKeyBuffer = '';
  if (transcriptRefreshTimer) {
    clearInterval(transcriptRefreshTimer);
    transcriptRefreshTimer = null;
  }
  if (process.stdout.writable) {
    process.stdout.write('\x1b[0m');
  }
  forcePiRedraw();
}

function handleDeviceInput(data, source = 'hardware') {
  const text = data == null ? '' : String(data);
  if (!text) {
    return;
  }
  if (source === 'hardware' && transcriptViewerActive) {
    handleTranscriptInput(text);
    return;
  }
  if (!sharedShell) {
    if (source === 'hardware' && text.includes('\u0011')) {
      openTranscriptViewer();
    }
    return;
  }

  let forwarded = '';
  if (source === 'hardware') {
    for (const ch of text) {
      if (ch === '\u0011') {
        forwarded = '';
        openTranscriptViewer();
        return;
      }
      if (ch === '\u0002') {
        toggleBrowserHelper();
        continue;
      }
      if (ch === '\u0015') {
        runAgentZeroUpdate(['--check']).catch((err) => {
          deviceUi.appendOutput(`[update] ${err.message}`);
          deviceUi.setStatus('AgentZero update failed');
        });
        continue;
      }
      forwarded += ch;
    }
  } else {
    forwarded = text;
  }

  if (forwarded) {
    sharedShell.write(forwarded);
  }
}

function startPiSession() {
  if (sharedShell) return sharedShell;
  const piArgs = [...PI_ARGS];
  if (fs.existsSync(SESSION_REPORT_EXTENSION)) {
    piArgs.push('--extension', SESSION_REPORT_EXTENSION);
  }
  try {
    sharedShell = pty.spawn(PI_COMMAND, piArgs, {
      name: 'xterm-256color',
      cols: TERMINAL_COLS,
      rows: TERMINAL_ROWS,
      cwd: PI_CWD,
      env: { ...process.env, AGENTZERO_SESSION_REPORT: SESSION_REPORT_PATH },
    });
  } catch (err) {
    const message = `\r\n[failed to start ${PI_COMMAND}: ${err.message}]\r\n`;
    appendTerminalBuffer(message);
    deviceUi.appendOutput(message);
    deviceUi.setStatus('Error');
    broadcastTerminal({ type: 'error', message: err.message });
    return null;
  }

  deviceUi.setStatus('Running');
  sharedShell.onData(writeTerminalOutput);
  sharedShell.onExit(({ exitCode, signal }) => {
    logAgentZero(`Pi exited ${exitCode ?? 'unknown'}${signal ? ` signal ${signal}` : ''}`);
    const message = `\r\n[process exited: ${exitCode ?? 'unknown'}${signal ? `, signal ${signal}` : ''}]\r\n`;
    appendTerminalBuffer(message);
    deviceUi.appendOutput(message);
    deviceUi.setStatus('Stopped');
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
    handleDeviceInput(chunk.toString('utf8'));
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
        handleDeviceInput(msg.data, 'browser');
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
  loadDeviceState();
  refreshPiSettingsState();
  saveDeviceState();
  deviceUi.setStatus(`Ready for ${deviceAuthProvider}`);
  startPiSession();
  attachStdinMirror();

  const publicDir = path.join(__dirname, '..', 'public');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/') {
      return serveText(
        res,
        200,
        browserEnabled ? htmlPage() : browserDisabledPage(),
        'text/html; charset=utf-8',
      );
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
      refreshPiSettingsState();
      saveDeviceState();
      return sendJson(res, 200, {
        workspace: ROOT,
        piCommand: PI_COMMAND,
        piArgs: PI_ARGS,
        piCwd: PI_CWD,
        piDefaultProvider,
        piDefaultModel,
        terminalCols: TERMINAL_COLS,
        terminalRows: TERMINAL_ROWS,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/device-ui') {
      return sendJson(res, 200, {
        ok: true,
        rendered: deviceUi.rendered,
        ui: deviceUi.snapshot(),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/transcript') {
      const transcript = getBrowserTranscript();
      const etag = `"${transcript.session || 'none'}|${transcript.mtimeMs}|${transcript.size}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      return sendJson(res, 200, {
        ok: true,
        session: transcript.session,
        mtimeMs: transcript.mtimeMs,
        blocks: transcript.blocks,
      }, { ETag: etag });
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
    const notice = browserEnabled
      ? [
          '',
          `[AgentZero] Browser helper: ${mirrorUrl}`,
          '[AgentZero] Open this URL in any browser on the device or network.',
          '[AgentZero] Browser helper is enabled.',
          '[AgentZero] Press Ctrl+Q to view the full session transcript.',
          '',
        ].join('\r\n')
      : [
          '',
          '[AgentZero] Browser helper is disabled.',
          '[AgentZero] Press Ctrl+B in the terminal to toggle it on.',
          '[AgentZero] Pi is already running in the shared terminal session.',
          '[AgentZero] Press Ctrl+Q to view the full session transcript.',
          '',
        ].join('\r\n');
    appendTerminalBuffer(notice);
    broadcastTerminal({ type: 'output', data: notice });
  });
}

main().catch((err) => {
  logAgentZero(`main failed: ${err.stack || err.message}`);
  process.exit(1);
});
