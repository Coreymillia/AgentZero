(() => {
  const previewEl = document.getElementById('typed-preview');
  const statusEl = document.getElementById('status');
  const workspaceEl = document.getElementById('workspace');
  const launchDirEl = document.getElementById('launch-dir');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const inputEl = document.getElementById('device-input');
  const sendBtn = document.getElementById('device-send');
  const chdirBtn = document.getElementById('device-chdir');
  const outputEl = document.getElementById('device-output');

  const state = {
    launchDir: '',
    mirrorUrl: `${location.origin}/mirror`,
    deviceUrl: location.origin,
    piRunning: false,
  };

  const history = [];
  let historyIndex = 0;
  let socket = null;

  const term = new Terminal({
    cursorBlink: false,
    scrollback: 5000,
    fontFamily: 'Menlo, Consolas, monospace',
    fontSize: 12,
    lineHeight: 1.0,
    convertEol: true,
    disableStdin: true,
    theme: {
      background: '#0a0f14',
      foreground: '#d6e2ff',
      cursor: '#80ffea',
      selectionBackground: 'rgba(128, 255, 234, 0.25)',
    },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(outputEl);
  fit.fit();

  function setStatus(text, level = '') {
    statusEl.textContent = text;
    statusEl.dataset.state = level;
  }

  function updatePreview() {
    if (!previewEl) return;
    const value = inputEl.value || '';
    previewEl.textContent = `pi> ${value}`;
  }

  function sendDeviceMessage(type, data) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type, data }));
  }

  function scrollOutputToBottom() {
    window.requestAnimationFrame(() => term.scrollToBottom());
  }

  function appendOutput(text) {
    term.write(text);
    scrollOutputToBottom();
  }

  function updateHeader(nextState = {}) {
    Object.assign(state, nextState);
    if (state.launchDir) {
      workspaceEl.textContent = state.launchDir;
      launchDirEl.textContent = state.launchDir;
    }
    if (state.mirrorUrl) {
      mirrorUrlEl.textContent = state.mirrorUrl;
      mirrorUrlEl.href = state.mirrorUrl;
    }
    if (typeof state.piRunning === 'boolean') {
      setStatus(state.piRunning ? 'Connected' : 'Starting…', state.piRunning ? 'ok' : 'warn');
    }
  }

  function sendResize() {
    if (!term.cols || !term.rows) return;
    sendDeviceMessage('resize', { cols: term.cols, rows: term.rows });
  }

  function sendResize() {
    if (!term.cols || !term.rows) return;
    sendDeviceMessage('resize', { cols: term.cols, rows: term.rows });
  }

  function submitLine() {
    const value = inputEl.value;
    const hasValue = value.trim().length > 0;

    if (!hasValue) {
      if (!state.piRunning) {
        sendDeviceMessage('start');
      }
      return;
    }

    history.push(value);
    historyIndex = history.length;

    if (!state.piRunning) {
      sendDeviceMessage('start');
    }

    sendDeviceMessage('submit', `${value}\r`);
    inputEl.value = '';
    updatePreview();
    inputEl.focus();
  }

  function changeDirectory() {
    const currentDir = state.launchDir || '/';
    const nextDir = window.prompt('Change launch directory', currentDir);
    if (nextDir == null) return;
    const trimmed = nextDir.trim();
    if (!trimmed || trimmed === currentDir) return;

    sendDeviceMessage('set-dir', trimmed);
    updateHeader({ launchDir: trimmed });

    if (state.piRunning) {
      const restartNow = window.confirm(`Restart Pi now in:\n${trimmed}`);
      if (restartNow) {
        sendDeviceMessage('restart');
        setStatus('Restarting…', 'warn');
      } else {
        setStatus('Launch directory updated', 'warn');
      }
    } else {
      setStatus('Launch directory updated', 'warn');
    }
  }

  function handleKeyDown(ev) {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      submitLine();
      return;
    }

    if (ev.key === 'ArrowUp') {
      if (!history.length) return;
      ev.preventDefault();
      historyIndex = Math.max(0, historyIndex - 1);
      inputEl.value = history[historyIndex] ?? '';
      updatePreview();
      return;
    }

    if (ev.key === 'ArrowDown') {
      if (!history.length) return;
      ev.preventDefault();
      historyIndex = Math.min(history.length, historyIndex + 1);
      inputEl.value = history[historyIndex] ?? '';
      updatePreview();
      return;
    }

    if (ev.key === 'Escape') {
      ev.preventDefault();
      inputEl.value = '';
      historyIndex = history.length;
      updatePreview();
    }
  }

  function connectDeviceSocket() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws/device`);

    socket.addEventListener('open', () => {
      setStatus('Connected', 'ok');
      sendResize();
      inputEl.focus();
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'state' && msg.data) {
        updateHeader(msg.data);
      } else if (msg.type === 'output') {
        appendOutput(msg.data);
      } else if (msg.type === 'exit') {
        appendOutput(`\r\n[process exited: ${msg.exitCode ?? 'unknown'}]\r\n`);
        updateHeader({ piRunning: false });
      } else if (msg.type === 'error') {
        appendOutput(`\r\n[error] ${msg.message}\r\n`);
        setStatus(msg.message || 'Error', 'bad');
      }
    });

    socket.addEventListener('close', () => setStatus('Disconnected', 'bad'));
    socket.addEventListener('error', () => setStatus('Connection error', 'bad'));
  }

  async function loadSession() {
    try {
      const res = await fetch('/api/session');
      if (!res.ok) return;
      const session = await res.json();
      updateHeader(session);
      if (!session.launchDir && session.cwd) {
        updateHeader({ launchDir: session.cwd });
      }
    } catch {
      // websocket will populate state if fetch fails
    }
  }

  inputEl.addEventListener('keydown', handleKeyDown);
  inputEl.addEventListener('input', updatePreview);
  sendBtn.addEventListener('click', submitLine);
  chdirBtn.addEventListener('click', changeDirectory);
  window.addEventListener('resize', () => {
    fit.fit();
    sendResize();
    scrollOutputToBottom();
  });

  loadSession().catch(() => {});
  connectDeviceSocket();
  updatePreview();
  inputEl.focus();
})();
