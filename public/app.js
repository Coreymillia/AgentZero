(() => {
  const statusEl = document.getElementById('status');
  const followBtn = document.getElementById('follow-live');
  const workspaceEl = document.getElementById('workspace');
  const modelEl = document.getElementById('pi-model');
  const providerEl = document.getElementById('pi-provider');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const termEl = document.getElementById('terminal');

  mirrorUrlEl.textContent = location.origin;
  mirrorUrlEl.href = location.origin;

  let followLive = true;

  const term = new Terminal({
    cursorBlink: true,
    scrollback: 5000,
    fontFamily: 'Menlo, Consolas, monospace',
    fontSize: 12,
    lineHeight: 1.0,
    theme: {
      background: '#0a0f14',
      foreground: '#d6e2ff',
      cursor: '#80ffea',
      selectionBackground: 'rgba(128, 255, 234, 0.25)',
    },
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(termEl);
  fit.fit();

  let socket;

  function setStatus(text, state = '') {
    statusEl.textContent = text;
    statusEl.dataset.state = state;
  }

  function scrollToLive() {
    window.requestAnimationFrame(() => {
      term.scrollToBottom();
    });
  }

  function setFollowLive(value) {
    followLive = value;
    followBtn.textContent = followLive ? 'Follow Live' : 'Scroll Back';
    followBtn.dataset.mode = followLive ? 'live' : 'scroll';
    followBtn.setAttribute('aria-pressed', String(!followLive));
    if (followLive) {
      scrollToLive();
      setStatus('Connected', 'ok');
    } else {
      setStatus('Viewing history', 'warn');
    }
  }

  function connectTerminal() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws/terminal`);

    socket.addEventListener('open', () => {
      setStatus('Connected', 'ok');
      term.focus();
      sendResize();
    });

    socket.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'output') {
        term.write(msg.data);
        if (followLive) scrollToLive();
      } else if (msg.type === 'exit') {
        term.writeln(`\r\n[process exited: ${msg.exitCode ?? 'unknown'}]\r\n`);
      } else if (msg.type === 'error') {
        term.writeln(`\r\n[error] ${msg.message}\r\n`);
      }
    });

    socket.addEventListener('close', () => setStatus('Disconnected', 'bad'));
    socket.addEventListener('error', () => setStatus('Connection error', 'bad'));
  }

  function sendInput(data) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'input', data }));
    }
  }

  function sendResize() {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
    }
  }

  term.attachCustomKeyEventHandler((ev) => {
    if (ev.type !== 'keydown') return true;

    if (followLive) return true;

    switch (ev.key) {
      case 'ArrowUp':
        term.scrollLines(-1);
        return false;
      case 'ArrowDown':
        term.scrollLines(1);
        return false;
      case 'PageUp':
        term.scrollPages(-1);
        return false;
      case 'PageDown':
        term.scrollPages(1);
        return false;
      case 'Home':
        term.scrollToTop();
        return false;
      case 'End':
        term.scrollToBottom();
        return false;
      default:
        return false;
    }
  });

  term.onScroll((viewportY) => {
    const atBottom = viewportY >= term.buffer.active.baseY;
    if (!atBottom && followLive) {
      setFollowLive(false);
    } else if (atBottom && !followLive) {
      setFollowLive(true);
    }
  });

  term.onData((data) => {
    if (!followLive) setFollowLive(true);
    sendInput(data);
    scrollToLive();
  });
  window.addEventListener('resize', () => {
    fit.fit();
    sendResize();
  });

  async function loadConfig() {
    const res = await fetch('/api/config');
    const cfg = await res.json();
    workspaceEl.textContent = cfg.workspace;
    if (modelEl) modelEl.textContent = cfg.piDefaultModel || 'unknown';
    if (providerEl) providerEl.textContent = cfg.piDefaultProvider || 'unknown';
  }

  followBtn.addEventListener('click', () => {
    setFollowLive(!followLive);
  });

  loadConfig().catch(() => {});
  connectTerminal();
  setFollowLive(true);
})();
