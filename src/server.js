const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const Busboy = require('busboy');
const WebSocket = require('ws');
const pty = require('node-pty');

const { DeviceUi } = require('./device-ui');
const {
  ensureToken,
  getBrowserUrls,
  getTokenPath,
  isAuthenticated,
  isValidToken,
  readTokenFile,
  sessionCookie,
} = require('./auth-token');
const { clip, readSessionBlocks, readSessionTranscript, renderTranscriptView, resolveActiveSession } = require('./transcript');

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
let browserTokenValue = '';
let browserTokenMtimeMs = -1;
let browserTokenSize = -1;
let browserOverlayActive = false;
let shareOverlayActive = false;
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

function ensurePiStartupSettings() {
  try {
    let parsed = {};
    try {
      parsed = JSON.parse(fs.readFileSync(PI_SETTINGS_PATH, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    let changed = false;
    if (parsed.quietStartup === undefined) {
      parsed.quietStartup = 'header';
      changed = true;
    }
    if (parsed.collapseChangelog === undefined) {
      parsed.collapseChangelog = true;
      changed = true;
    }
    if (!changed) return;
    fs.mkdirSync(path.dirname(PI_SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(PI_SETTINGS_PATH, `${JSON.stringify(parsed, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // Best effort: Pi can still start with its launch-time default.
  }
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
  const baseResolved = path.resolve(base);
  const normalizedBase = baseResolved.endsWith(path.sep) ? baseResolved : `${baseResolved}${path.sep}`;
  if (resolved !== baseResolved && !resolved.startsWith(normalizedBase)) {
    throw new Error('Path escapes workspace');
  }
  return resolved;
}

function getWorkspaceRootReal() {
  return fs.realpathSync(ROOT);
}

function ensureInsideWorkspace(realPath, label = 'Path') {
  const rootReal = getWorkspaceRootReal();
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  if (realPath !== rootReal && !realPath.startsWith(prefix)) {
    throw new Error(`${label} escapes workspace`);
  }
  const relative = path.relative(rootReal, realPath).split(path.sep);
  if (relative.some((segment) => segment === '.agentzero')) {
    throw new Error('Path is not accessible');
  }
  return realPath;
}

function isBlockedWorkspacePath(relPath) {
  const normalized = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  return normalized.split('/').some((segment) => segment === '.agentzero');
}

function workspacePath(relPath = '', { allowMissing = false } = {}) {
  if (isBlockedWorkspacePath(relPath)) {
    throw new Error('Path is not accessible');
  }
  const resolved = safeResolve(ROOT, relPath);
  if (allowMissing) {
    let existing = resolved;
    while (!fs.existsSync(existing)) {
      const parent = path.dirname(existing);
      if (parent === existing) break;
      existing = parent;
    }
    const realExisting = ensureInsideWorkspace(fs.realpathSync(existing));
    if (realExisting === resolved) return realExisting;
    const suffix = path.relative(existing, resolved);
    return ensureInsideWorkspace(path.join(realExisting, suffix));
  }
  return ensureInsideWorkspace(fs.realpathSync(resolved));
}

async function listDirectory(relPath = '') {
  const dir = workspacePath(relPath);
  const rootReal = getWorkspaceRootReal();
  const stat = await fsp.stat(dir);
  if (!stat.isDirectory()) {
    throw new Error('Not a directory');
  }
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (entry.name === '.agentzero') continue;
    const abs = path.join(dir, entry.name);
    let lstat;
    try {
      lstat = await fsp.lstat(abs);
    } catch {
      continue;
    }
    let targetStat = lstat;
    if (lstat.isSymbolicLink()) {
      try {
        const real = ensureInsideWorkspace(await fsp.realpath(abs));
        targetStat = await fsp.stat(real);
      } catch {
        continue;
      }
    }
    const relative = path.relative(rootReal, abs).split(path.sep).join('/');
    files.push({
      name: entry.name,
      type: targetStat.isDirectory() ? 'directory' : (targetStat.isFile() ? 'file' : 'other'),
      size: targetStat.size,
      mtimeMs: targetStat.mtimeMs,
      path: relative,
    });
  }
  return {
    path: path.relative(rootReal, dir).split(path.sep).join('/'),
    files,
  };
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
      <button id="qr-open" class="small-btn" type="button">QR / Share</button>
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
    <section class="panel files-panel">
      <div class="panel-header">
        <h2>Files</h2>
        <div class="files-tools">
          <span id="files-status" class="hint">Loading…</span>
          <button id="files-refresh" class="small-btn" type="button">Refresh</button>
        </div>
      </div>
      <div class="files-toolbar">
        <span id="files-path" class="files-path">/</span>
        <button id="files-up" class="small-btn" type="button">Up</button>
      </div>
      <div id="files-list" class="files-list" aria-label="Workspace files"></div>
      <div class="upload-drop" id="upload-drop">
        <input id="upload-input" type="file" multiple hidden />
        <button id="upload-button" class="upload-btn" type="button">Upload files</button>
        <span class="hint">or drag files here</span>
      </div>
    </section>
  </main>
  <div id="qr-modal" class="qr-modal" hidden>
    <div class="qr-dialog" role="dialog" aria-modal="true" aria-labelledby="qr-title">
      <div class="qr-dialog-header">
        <h2 id="qr-title">Scan to connect</h2>
        <button id="qr-close" class="small-btn" type="button">Close</button>
      </div>
      <div class="qr-grid">
        <section class="qr-card">
          <h3>WebUI</h3>
          <div id="qr-webui" class="qr-code"></div>
          <a id="qr-webui-url" class="qr-url" href="#" target="_blank" rel="noreferrer"></a>
          <p class="qr-note">Open the WebUI on a phone or PC. The browser token is shown on the device with <code>Ctrl+B</code> or <code>agentzero token</code> and is intentionally not embedded in the QR URL.</p>
        </section>
        <section class="qr-card">
          <h3>GitHub repository</h3>
          <div id="qr-github" class="qr-code"></div>
          <a id="qr-github-url" class="qr-url" href="https://github.com/Coreymillia/AgentZero" target="_blank" rel="noreferrer"></a>
          <p class="qr-note">Scan to open the AgentZero source repository on GitHub.</p>
        </section>
      </div>
    </div>
  </div>
  <script src="/vendor/xterm.js"></script>
  <script src="/vendor/xterm-addon-fit.js"></script>
  <script src="/vendor/qrcode.js"></script>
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
  const targetDir = workspacePath(targetRel, { allowMissing: true });
  await fsp.mkdir(targetDir, { recursive: true });
  const realTargetDir = ensureInsideWorkspace(fs.realpathSync(targetDir));
  const rootReal = getWorkspaceRootReal();

  const busboy = Busboy({ headers: req.headers, limits: { fileSize: 1024 * 1024 * 1024 } });
  const files = [];
  const errors = [];
  let pending = 0;
  let busboyFinished = false;

  const respondWhenDone = () => {
    if (!busboyFinished || pending > 0) return;
    if (errors.length) {
      sendJson(res, 400, { ok: false, errors });
      return;
    }
    sendJson(res, 200, { ok: true, files });
  };

  busboy.on('file', (fieldname, file, info) => {
    let filename = path.basename(String(info.filename || 'upload.bin')).replace(/[\x00-\x1f\x7f]/g, '_').trim();
    if (!filename || filename === '.' || filename === '..') filename = 'upload.bin';
    if (filename === '.agentzero') {
      errors.push('Invalid filename');
      file.resume();
      return;
    }
    const targetPath = path.join(realTargetDir, filename);
    let existing = null;
    try {
      existing = fs.lstatSync(targetPath);
    } catch {
      existing = null;
    }
    if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
      errors.push(`Cannot overwrite non-regular file: ${filename}`);
      file.resume();
      return;
    }
    const out = fs.createWriteStream(targetPath);
    const entry = {
      fieldname,
      filename,
      path: path.relative(rootReal, targetPath).split(path.sep).join('/'),
    };
    files.push(entry);
    pending += 1;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      pending -= 1;
      respondWhenDone();
    };
    out.on('finish', settle);
    out.on('error', (err) => {
      errors.push(`${filename}: ${err.message}`);
      settle();
    });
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
    busboyFinished = true;
    respondWhenDone();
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
  if (process.stdout.writable && !transcriptViewerActive && !browserOverlayActive && !shareOverlayActive) {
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

function closeTerminalClients() {
  for (const ws of terminalClients) {
    try {
      ws.close(1000, 'Authorization changed');
    } catch {
      // Ignore close errors.
    }
  }
  terminalClients.clear();
}

function loadBrowserToken(force = false) {
  const envToken = process.env.AGENTZERO_TOKEN ? String(process.env.AGENTZERO_TOKEN).trim() : '';
  if (envToken) {
    const changed = Boolean(browserTokenValue) && browserTokenValue !== envToken;
    browserTokenValue = envToken;
    browserTokenMtimeMs = -1;
    browserTokenSize = -1;
    if (changed) closeTerminalClients();
    return browserTokenValue;
  }

  const tokenPath = getTokenPath();
  let stat = null;
  try {
    stat = fs.statSync(tokenPath);
  } catch {
    stat = null;
  }
  if (!stat) {
    try {
      ensureToken();
      stat = fs.statSync(tokenPath);
    } catch {
      return browserTokenValue;
    }
  }
  if (!force && browserTokenValue
      && stat.mtimeMs === browserTokenMtimeMs
      && stat.size === browserTokenSize) {
    return browserTokenValue;
  }
  const token = readTokenFile();
  if (!token) return browserTokenValue;
  const changed = Boolean(browserTokenValue) && token !== browserTokenValue;
  browserTokenValue = token;
  browserTokenMtimeMs = stat.mtimeMs;
  browserTokenSize = stat.size;
  if (changed) closeTerminalClients();
  return browserTokenValue;
}

function initializeBrowserToken() {
  loadBrowserToken(true);
  const timer = setInterval(() => {
    try {
      loadBrowserToken(false);
    } catch {
      // Best effort token reload.
    }
  }, 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

function isSameOriginRequest(req) {
  const origin = req.headers && req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function readRequestBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request too large'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

function loginPage(errorMessage = '') {
  const error = errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : '';
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AgentZero sign in</title>
  <style>
    :root { color-scheme: dark; font-family: system-ui, sans-serif; }
    html, body { margin: 0; min-height: 100%; background: #080b10; color: #d8e4ff; }
    body { display: grid; place-items: center; padding: 24px; }
    .card { width: min(460px, 100%); border: 1px solid #27364c; border-radius: 16px; padding: 22px; background: #0f1620; }
    h1 { margin: 0 0 10px; font-size: 20px; }
    p { margin: 0 0 14px; line-height: 1.45; color: #b8c7e6; }
    .error { color: #ff9b9b; }
    label { display: block; margin-bottom: 6px; font-size: 13px; color: #9fb0c8; }
    input { box-sizing: border-box; width: 100%; margin-bottom: 14px; padding: 10px 12px; border: 1px solid #27364c; border-radius: 10px; background: #121b29; color: #d8e4ff; font: inherit; }
    button { width: 100%; padding: 10px 12px; border: 1px solid #3d4e72; border-radius: 10px; background: #25304a; color: #d8e4ff; font: inherit; cursor: pointer; }
    .note { margin-top: 16px; font-size: 12px; color: #8ea3c1; }
    code { padding: 2px 5px; border-radius: 5px; background: #121b29; }
  </style>
</head>
<body>
  <div class="card">
    <h1>AgentZero browser sign in</h1>
    <p>Enter the browser token shown on the device.</p>
    ${error}
    <form method="post" action="/auth">
      <label for="token">Browser token</label>
      <input id="token" name="token" type="password" autocomplete="off" autofocus placeholder="Enter token" />
      <button type="submit">Sign in</button>
    </form>
    <p class="note">On the device, press <code>Ctrl+B</code> to show the token, or run <code>agentzero token</code>.</p>
  </div>
</body>
</html>`;
}

async function handleAuthLogin(req, res) {
  if (!isSameOriginRequest(req)) {
    return serveText(res, 403, 'Forbidden');
  }
  let body;
  try {
    body = await readRequestBody(req);
  } catch (err) {
    return serveText(res, 400, err.message);
  }
  const token = new URLSearchParams(body).get('token') || '';
  const currentToken = loadBrowserToken();
  if (!isValidToken(token, currentToken)) {
    return serveText(res, 401, loginPage('Invalid token.'), 'text/html; charset=utf-8');
  }
  res.writeHead(303, {
    Location: '/',
    'Set-Cookie': sessionCookie(currentToken),
    'Cache-Control': 'no-store',
  });
  res.end();
}

function renderBrowserTokenOverlay() {
  if (!browserOverlayActive) return;
  const token = loadBrowserToken() || '(unavailable)';
  const urls = getBrowserUrls(PORT);
  const localUrl = `http://127.0.0.1:${PORT}/`;
  const primaryUrl = urls.find((url) => !url.includes('127.0.0.1') && !url.includes('localhost')) || urls[0] || localUrl;
  const rows = [
    'Browser helper: ON',
    `URL: ${clip(primaryUrl, TERMINAL_COLS - 5)}`,
    `Local: ${clip(localUrl, TERMINAL_COLS - 7)}`,
    'Token:',
    clip(token, TERMINAL_COLS),
    '',
    'Enter token in browser',
    'Press any key to return',
  ].slice(0, TERMINAL_ROWS).map((line) => clip(line, TERMINAL_COLS));
  if (process.stdout.writable) {
    process.stdout.write(`\x1b[2J\x1b[H\x1b[0m${rows.join('\r\n')}`);
  }
}

function openBrowserTokenOverlay() {
  if (transcriptViewerActive) closeTranscriptViewer();
  if (shareOverlayActive) closeShareOverlay();
  browserOverlayActive = true;
  renderBrowserTokenOverlay();
}

function closeBrowserTokenOverlay() {
  if (!browserOverlayActive) return;
  browserOverlayActive = false;
  if (process.stdout.writable) process.stdout.write('\x1b[0m');
  forcePiRedraw();
}

function renderShareOverlay() {
  if (!shareOverlayActive) return;
  const token = loadBrowserToken() || '(unavailable)';
  const urls = getBrowserUrls(PORT);
  const localUrl = `http://127.0.0.1:${PORT}/`;
  const primaryUrl = urls.find((url) => !url.includes('127.0.0.1') && !url.includes('localhost')) || urls[0] || localUrl;
  const rows = [
    'Share / QR',
    `WebUI: ${clip(primaryUrl, TERMINAL_COLS - 7)}`,
    `Local: ${clip(localUrl, TERMINAL_COLS - 7)}`,
    `Token: ${clip(token, TERMINAL_COLS - 7)}`,
    `GitHub: ${clip('https://github.com/Coreymillia/AgentZero', TERMINAL_COLS - 8)}`,
    'QR: open WebUI, click QR / Share',
    'or press Alt+Shift+Q in browser',
    'Press any key to return',
  ].slice(0, TERMINAL_ROWS).map((line) => clip(line, TERMINAL_COLS));
  if (process.stdout.writable) {
    process.stdout.write(`\x1b[2J\x1b[H\x1b[0m${rows.join('\r\n')}`);
  }
}

function openShareOverlay() {
  if (transcriptViewerActive) closeTranscriptViewer();
  if (browserOverlayActive) closeBrowserTokenOverlay();
  shareOverlayActive = true;
  renderShareOverlay();
}

function closeShareOverlay() {
  if (!shareOverlayActive) return;
  shareOverlayActive = false;
  if (process.stdout.writable) process.stdout.write('\x1b[0m');
  forcePiRedraw();
}

function toggleBrowserHelper() {
  browserEnabled = !browserEnabled;
  if (!browserEnabled) closeTerminalClients();
  try {
    saveDeviceState();
  } catch {
    // Ignore save errors here; the toggle still applies in memory.
  }
  const state = browserEnabled ? 'enabled' : 'disabled';
  deviceUi.appendOutput(`[browser] helper ${state}.`);
  deviceUi.setStatus(`Browser helper ${state}`);
  if (browserEnabled) openBrowserTokenOverlay();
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
  if (source === 'hardware' && browserOverlayActive) {
    const toggleAgain = text.includes('\u0002');
    closeBrowserTokenOverlay();
    if (toggleAgain) toggleBrowserHelper();
    return;
  }
  if (source === 'hardware' && shareOverlayActive) {
    closeShareOverlay();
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
      if (ch === '\u0012') {
        forwarded = '';
        openShareOverlay();
        return;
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
  const filePath = workspacePath(rel);
  const stat = await fsp.stat(filePath);
  if (!stat.isFile()) return serveText(res, 400, 'Not a file');
  const safeName = path.basename(filePath).replace(/["\r\n]/g, '_');
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Disposition': `attachment; filename="${safeName}"`,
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
  ensurePiStartupSettings();
  loadDeviceState();
  refreshPiSettingsState();
  saveDeviceState();
  initializeBrowserToken();
  deviceUi.setStatus(`Ready for ${deviceAuthProvider}`);
  startPiSession();
  attachStdinMirror();

  const publicDir = path.join(__dirname, '..', 'public');

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === 'GET' && url.pathname === '/health') {
      return serveText(res, 200, 'ok');
    }

    if (!browserEnabled) {
      if (req.method === 'GET' && url.pathname === '/') {
        return serveText(res, 200, browserDisabledPage(), 'text/html; charset=utf-8');
      }
      return serveText(res, 403, 'Browser helper is disabled');
    }

    if (url.pathname === '/auth') {
      if (req.method === 'POST') {
        return await handleAuthLogin(req, res);
      }
      if (req.method === 'GET') {
        return serveText(res, 200, loginPage(), 'text/html; charset=utf-8');
      }
      return serveText(res, 405, 'Method not allowed');
    }

    const token = loadBrowserToken();
    if (!isAuthenticated(req.headers, token)) {
      if (req.method === 'GET' && url.pathname === '/') {
        return serveText(res, 200, loginPage(), 'text/html; charset=utf-8');
      }
      if (url.pathname.startsWith('/api/')) {
        return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      }
      return serveText(res, 401, 'Unauthorized');
    }

    if (req.method === 'POST' && !isSameOriginRequest(req)) {
      return sendJson(res, 403, { ok: false, error: 'Forbidden' });
    }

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
        browserUrls: getBrowserUrls(PORT),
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
        const listing = await listDirectory(relPath);
        return sendJson(res, 200, { ok: true, path: listing.path, files: listing.files });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/upload') {
      try {
        return await handleUpload(req, res, url.searchParams);
      } catch (err) {
        if (!res.headersSent) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/download') {
      try {
        return await handleDownload(req, res, url.searchParams);
      } catch (err) {
        if (!res.headersSent) {
          return sendJson(res, 400, { ok: false, error: err.message });
        }
      }
    }

    return serveText(res, 404, 'Not found');
  });

  const wss = new WebSocket.Server({ noServer: true });
  wss.on('connection', createTerminalSocket);

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const reject = (status, reason) => {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    if (url.pathname !== '/ws/terminal') {
      reject(404, 'Not Found');
      return;
    }
    if (!browserEnabled) {
      reject(403, 'Forbidden');
      return;
    }
    if (!isSameOriginRequest(req)) {
      reject(403, 'Forbidden');
      return;
    }
    if (!isAuthenticated(req.headers, loadBrowserToken())) {
      reject(401, 'Unauthorized');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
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
          '[AgentZero] Press Ctrl+R for WebUI, token, and GitHub share info.',
          '',
        ].join('\r\n')
      : [
          '',
          '[AgentZero] Browser helper is disabled.',
          '[AgentZero] Press Ctrl+B in the terminal to toggle it on.',
          '[AgentZero] Pi is already running in the shared terminal session.',
          '[AgentZero] Press Ctrl+Q to view the full session transcript.',
          '[AgentZero] Press Ctrl+R for WebUI, token, and GitHub share info.',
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
