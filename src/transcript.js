const fs = require('fs');
const path = require('path');

const ANSI = {
  reset: '\x1b[0m',
  header: '\x1b[1;36m',
  dim: '\x1b[2m',
  user: '\x1b[36m',
  thinking: '\x1b[2;35m',
  toolCall: '\x1b[33m',
  toolResult: '\x1b[2;37m',
  error: '\x1b[31m',
  notice: '\x1b[1;36m',
};

function clip(text, width) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  if (width <= 0) return '';
  if (value.length <= width) return value;
  if (width === 1) return '…';
  return `${value.slice(0, width - 1)}…`;
}

function wrapText(text, width) {
  const safeWidth = Math.max(1, Number(width) || 1);
  const source = String(text == null ? '' : text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ');
  const result = [];
  for (const line of source.split('\n')) {
    if (!line) {
      result.push('');
      continue;
    }
    let remaining = line;
    while (remaining.length > safeWidth) {
      let cut = remaining.lastIndexOf(' ', safeWidth);
      if (cut <= 0) cut = safeWidth;
      result.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut);
      if (remaining.startsWith(' ')) remaining = remaining.slice(1);
    }
    result.push(remaining);
  }
  return result;
}

function textFromContent(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    } else if (item.type === 'thinking' && typeof item.thinking === 'string') {
      parts.push(item.thinking);
    }
  }
  return parts.join('\n');
}

function formatToolArgs(name, args) {
  if (args == null) return '';
  if (typeof args === 'string') return args;
  if (typeof args !== 'object') return String(args);
  if (name === 'bash' && typeof args.command === 'string') return args.command;
  try {
    return JSON.stringify(args);
  } catch {
    return String(args);
  }
}

function messageBlocks(message) {
  if (!message || typeof message !== 'object') return [];
  const role = message.role;
  const content = Array.isArray(message.content)
    ? message.content
    : [{ type: 'text', text: message.content == null ? '' : String(message.content) }];
  const blocks = [];

  if (role === 'user') {
    const text = textFromContent(content).trim();
    if (text) blocks.push({ style: 'user', text: `> ${text}` });
  } else if (role === 'assistant') {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'thinking' && typeof item.thinking === 'string' && item.thinking.trim()) {
        blocks.push({ style: 'thinking', text: `[thinking]\n${item.thinking}` });
      } else if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
        blocks.push({ style: 'assistant', text: item.text });
      } else if (item.type === 'toolCall') {
        const name = item.name || 'tool';
        const args = formatToolArgs(name, item.arguments);
        blocks.push({ style: 'toolCall', text: `[tool call: ${name}]${args ? `\n${args}` : ''}` });
      }
    }
    if (typeof message.errorMessage === 'string' && message.errorMessage.trim()) {
      blocks.push({ style: 'error', text: `[error]\n${message.errorMessage}` });
    }
  } else if (role === 'toolResult') {
    const name = message.toolName || 'tool';
    const output = textFromContent(content).trim();
    const label = message.isError ? `[tool result: ${name} · error]` : `[tool result: ${name}]`;
    blocks.push({ style: message.isError ? 'error' : 'toolResult', text: `${label}${output ? `\n${output}` : '\n(no output)'}` });
  }

  return blocks;
}

function readSessionEntries(sessionPath) {
  const entries = [];
  const raw = fs.readFileSync(sessionPath, 'utf8');
  for (const rawLine of raw.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }

    let blocks = [];
    if (entry.type === 'message') {
      blocks = messageBlocks(entry.message);
    } else if (entry.type === 'session_info' && typeof entry.name === 'string' && entry.name.trim()) {
      blocks = [{ style: 'notice', text: `[session: ${entry.name.trim()}]` }];
    }
    if (blocks.length) entries.push(blocks);
  }
  return entries;
}

function readSessionBlocks(sessionPath) {
  return readSessionEntries(sessionPath).flat();
}

function readSessionTranscript(sessionPath, width = 34) {
  const lines = [];
  for (const blocks of readSessionEntries(sessionPath)) {
    for (const block of blocks) {
      for (const line of wrapText(block.text, width)) {
        lines.push({ text: line, style: block.style });
      }
    }
    lines.push({ text: '', style: 'spacer' });
  }
  return lines;
}

function encodeProjectDir(cwd) {
  const normalized = path.resolve(cwd);
  return `--${normalized.replace(/^\/+/, '').replace(/[/\\:]/g, '-')}--`;
}

function findLatestSessionFile(cwd, env = process.env) {
  const home = env.HOME || require('os').homedir();
  const agentDir = env.PI_CODING_AGENT_DIR
    ? path.resolve(env.PI_CODING_AGENT_DIR)
    : path.join(home, '.pi', 'agent');
  const candidates = [];

  const override = env.PI_CODING_AGENT_SESSION_DIR;
  if (override) {
    const overridePath = path.resolve(override);
    try {
      if (fs.statSync(overridePath).isDirectory()) candidates.push(overridePath);
      else if (fs.statSync(path.dirname(overridePath)).isDirectory()) candidates.push(path.dirname(overridePath));
    } catch {
      // Ignore invalid override.
    }
  }

  try {
    const settings = JSON.parse(fs.readFileSync(path.join(agentDir, 'settings.json'), 'utf8'));
    if (settings && typeof settings.sessionDir === 'string' && settings.sessionDir.trim()) {
      const configured = path.resolve(cwd, settings.sessionDir.trim());
      try {
        if (fs.statSync(configured).isDirectory()) candidates.push(configured);
      } catch {
        // Ignore invalid settings path.
      }
    }
  } catch {
    // No global settings or not readable.
  }

  candidates.push(path.join(agentDir, 'sessions', encodeProjectDir(cwd)));

  let best = null;
  let bestMtime = -1;
  const seen = new Set();
  for (const directory of candidates) {
    if (seen.has(directory)) continue;
    seen.add(directory);
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const filePath = path.join(directory, entry.name);
      if (fs.lstatSync(filePath).isSymbolicLink()) continue;
      let stat;
      try {
        stat = fs.statSync(filePath);
      } catch {
        continue;
      }
      if (stat.mtimeMs > bestMtime) {
        bestMtime = stat.mtimeMs;
        best = filePath;
      }
    }
  }
  return best;
}

function resolveActiveSession(reportPath, cwd, env = process.env) {
  try {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    if (report && typeof report.session === 'string' && report.session.trim()) {
      const reported = path.resolve(report.session);
      try {
        if (fs.statSync(reported).isFile()) return reported;
      } catch {
        // Fall back to session directory lookup.
      }
    }
  } catch {
    // No report yet.
  }
  return findLatestSessionFile(cwd, env);
}

function renderTranscriptView({ lines, width = 34, height = 32, scrollTop = 0 }) {
  const safeWidth = Math.max(1, Number(width) || 1);
  const safeHeight = Math.max(3, Number(height) || 3);
  const bodyHeight = safeHeight - 2;
  const maxTop = Math.max(0, lines.length - bodyHeight);
  const top = Math.max(0, Math.min(Number(scrollTop) || 0, maxTop));
  const end = Math.min(lines.length, top + bodyHeight);
  const rows = [];

  const header = clip(`AgentZero transcript ${lines.length ? `${top + 1}-${end}/${lines.length}` : 'empty'}`, safeWidth);
  rows.push(`${ANSI.header}${header}${ANSI.reset}`);

  for (let index = 0; index < bodyHeight; index += 1) {
    const item = lines[top + index];
    if (!item || !item.text) {
      rows.push('');
      continue;
    }
    const text = item.text.slice(0, safeWidth);
    const style = ANSI[item.style] || '';
    rows.push(style ? `${style}${text}${ANSI.reset}` : text);
  }

  rows.push(`${ANSI.dim}${clip('PgUp/PgDn Up/Dn  Ctrl+Q close', safeWidth)}${ANSI.reset}`);
  return {
    top,
    maxTop,
    rows,
    text: `\x1b[2J\x1b[H${rows.join('\r\n')}`,
  };
}

module.exports = {
  ANSI,
  clip,
  wrapText,
  readSessionBlocks,
  readSessionTranscript,
  findLatestSessionFile,
  resolveActiveSession,
  renderTranscriptView,
};
