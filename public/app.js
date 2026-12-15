(() => {
  const statusEl = document.getElementById('status');
  const followBtn = document.getElementById('follow-live');
  const workspaceEl = document.getElementById('workspace');
  const modelEl = document.getElementById('pi-model');
  const providerEl = document.getElementById('pi-provider');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const termEl = document.getElementById('terminal');
  const modeHintEl = document.getElementById('modeHint');

  if (mirrorUrlEl) {
    mirrorUrlEl.textContent = location.origin;
    mirrorUrlEl.href = location.origin;
  }

  let deviceCols = 45;
  let deviceRows = 10;
  const term = new Terminal({
    cols: deviceCols,
    rows: deviceRows,
    cursorBlink: true,
    scrollback: 5000,
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 12,
    lineHeight: 1.0,
    allowTransparency: true,
    theme: {
      background: '#0a0f14',
      foreground: '#d6e2ff',
      cursor: '#80ffea',
      selectionBackground: 'rgba(128, 255, 234, 0.25)',
    },
  });
  term.open(termEl);

  let socket = null;
  let followLive = true;
  let reconnectTimer = null;

  function setStatus(text, state = '') {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.state = state;
  }

  function updateFollowButton() {
    if (!followBtn) return;
    followBtn.textContent = followLive ? 'Pause' : 'Resume';
    followBtn.dataset.mode = followLive ? 'live' : 'pause';
    followBtn.setAttribute('aria-pressed', String(!followLive));
  }

  function updateModeHint() {
    if (!modeHintEl) return;
    modeHintEl.textContent = followLive ? 'Live' : 'Viewing history';
  }

  function getViewport() {
    return termEl ? termEl.querySelector('.xterm-viewport') : null;
  }

  function scrollToBottom() {
    term.scrollToBottom();
    const viewport = getViewport();
    if (viewport) {
      viewport.scrollTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    }
  }

  function setFollowLive(nextFollowLive) {
    followLive = Boolean(nextFollowLive);
    updateFollowButton();
    updateModeHint();
    if (followLive) {
      scrollToBottom();
      setStatus('Connected', 'ok');
    }
  }

  function loadConfig() {
    return fetch('/api/config')
      .then((res) => res.json())
      .then((cfg) => {
        if (workspaceEl) workspaceEl.textContent = cfg.workspace || '';
        if (modelEl) modelEl.textContent = cfg.piDefaultModel || 'unknown';
        if (providerEl) providerEl.textContent = cfg.piDefaultProvider || 'unknown';
        if (Number.isFinite(cfg.terminalCols) && Number.isFinite(cfg.terminalRows)) {
          deviceCols = cfg.terminalCols;
          deviceRows = cfg.terminalRows;
          term.resize(deviceCols, deviceRows);
        }
      })
      .catch(() => {});
  }

  function sendInput(data) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: 'input', data }));
  }

  const wheelThresholdPx = 60;
  let wheelAccumulator = 0;

  function handleTerminalWheel(event) {
    const active = term.buffer?.active;
    if (!active || active.type !== 'alternate') {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();

    let delta = event.deltaY;
    if (event.deltaMode === 1) {
      delta *= 16;
    } else if (event.deltaMode === 2) {
      delta *= 100;
    }
    if (!delta) return;

    if ((wheelAccumulator < 0 && delta > 0) || (wheelAccumulator > 0 && delta < 0)) {
      wheelAccumulator = 0;
    }
    wheelAccumulator += delta;

    let steps = 0;
    while (Math.abs(wheelAccumulator) >= wheelThresholdPx && steps < 3) {
      sendInput(wheelAccumulator < 0 ? '\x1b[5~' : '\x1b[6~');
      wheelAccumulator -= Math.sign(wheelAccumulator) * wheelThresholdPx;
      steps += 1;
    }
  }

  termEl.addEventListener('wheel', handleTerminalWheel, { passive: false, capture: true });

  function connect() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws/terminal`);

    socket.addEventListener('open', () => {
      setStatus('Connected', 'ok');
      term.focus();
      if (followLive) {
        scrollToBottom();
      }
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'output') {
        const shouldFollow = followLive;
        term.write(msg.data, () => {
          if (shouldFollow) {
            scrollToBottom();
          }
        });
      } else if (msg.type === 'exit') {
        term.writeln(`\r\n[process exited: ${msg.exitCode ?? 'unknown'}]\r\n`);
      } else if (msg.type === 'error') {
        term.writeln(`\r\n[error] ${msg.message}\r\n`);
      }
    });

    socket.addEventListener('close', () => {
      setStatus('Reconnecting…', 'warn');
      reconnectTimer = window.setTimeout(connect, 1000);
    });

    socket.addEventListener('error', () => {
      setStatus('Connection error', 'bad');
    });
  }

  term.onData((data) => {
    sendInput(data);
    if (!followLive) {
      setFollowLive(true);
    }
  });

  term.onScroll((viewportY) => {
    const active = term.buffer?.active;
    const atBottom = Boolean(active) && viewportY >= active.baseY;
    if (!atBottom && followLive) {
      setFollowLive(false);
    } else if (atBottom && !followLive) {
      setFollowLive(true);
    }
  });

  if (followBtn) {
    followBtn.addEventListener('click', () => {
      setFollowLive(!followLive);
    });
  }

  termEl.addEventListener('click', () => {
    term.focus();
  });

  loadConfig();
  updateFollowButton();
  updateModeHint();
  connect();
})();
