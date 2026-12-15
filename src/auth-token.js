const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const COOKIE_NAME = 'agentzero_session';
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const SESSION_CONTEXT = 'agentzero-browser-session';

function getConfigDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME
    ? path.resolve(env.XDG_CONFIG_HOME)
    : path.join(env.HOME || os.homedir(), '.config');
  return path.join(base, 'agentzero');
}

function getTokenPath(env = process.env) {
  if (env.AGENTZERO_TOKEN_PATH) return path.resolve(env.AGENTZERO_TOKEN_PATH);
  return path.join(getConfigDir(env), 'browser-token');
}

function generateToken() {
  return crypto.randomBytes(18).toString('base64url');
}

function writeTokenFile(token, env = process.env) {
  const target = getTokenPath(env);
  const directory = path.dirname(target);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(directory, 0o700);
  } catch {
    // Best effort on filesystems without chmod support.
  }
  const temp = path.join(
    directory,
    `.${path.basename(target)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`,
  );
  try {
    fs.writeFileSync(temp, `${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, target);
  } catch (err) {
    try {
      fs.unlinkSync(temp);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
  return target;
}

function readTokenFile(env = process.env) {
  try {
    const value = fs.readFileSync(getTokenPath(env), 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

function ensureToken(env = process.env) {
  const envToken = env.AGENTZERO_TOKEN ? String(env.AGENTZERO_TOKEN).trim() : '';
  if (envToken) return envToken;
  let token = readTokenFile(env);
  if (!token) {
    token = generateToken();
    writeTokenFile(token, env);
  }
  return token;
}

function rotateToken(env = process.env) {
  const token = generateToken();
  writeTokenFile(token, env);
  return token;
}

function timingSafeStringEqual(a, b) {
  const left = Buffer.from(String(a == null ? '' : a));
  const right = Buffer.from(String(b == null ? '' : b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isValidToken(input, token) {
  if (!token) return false;
  return timingSafeStringEqual(input, token);
}

function sessionValue(token) {
  return crypto.createHmac('sha256', String(token)).update(SESSION_CONTEXT).digest('base64url');
}

function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    let value = part.slice(index + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Keep the raw value if it is not valid percent-encoding.
    }
    cookies[name] = value;
  }
  return cookies;
}

function sessionCookie(token, { maxAge = COOKIE_MAX_AGE } = {}) {
  return `${COOKIE_NAME}=${sessionValue(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

function isAuthenticated(headers, token) {
  if (!token) return false;
  const cookies = parseCookies(headers && headers.cookie);
  return timingSafeStringEqual(cookies[COOKIE_NAME], sessionValue(token));
}

function getBrowserUrls(port = 3000) {
  const urls = [];
  const add = (url) => {
    if (!urls.includes(url)) urls.push(url);
  };
  add(`http://127.0.0.1:${port}/`);
  try {
    const interfaces = os.networkInterfaces();
    for (const addresses of Object.values(interfaces)) {
      for (const address of addresses || []) {
        if (!address || address.internal || address.family !== 'IPv4') continue;
        add(`http://${address.address}:${port}/`);
      }
    }
  } catch {
    // Network interface lookup is best effort.
  }
  return urls;
}

module.exports = {
  COOKIE_MAX_AGE,
  COOKIE_NAME,
  ensureToken,
  generateToken,
  getBrowserUrls,
  getConfigDir,
  getTokenPath,
  isAuthenticated,
  isValidToken,
  parseCookies,
  readTokenFile,
  rotateToken,
  sessionCookie,
  sessionValue,
  timingSafeStringEqual,
  writeTokenFile,
};
