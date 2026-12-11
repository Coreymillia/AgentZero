(() => {
  const statusEl = document.getElementById('status');
  const followBtn = document.getElementById('follow-live');
  const workspaceEl = document.getElementById('workspace');
  const modelEl = document.getElementById('pi-model');
  const providerEl = document.getElementById('pi-provider');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const commandlineViewport = document.getElementById('commandlineViewport');
  const commandlineContent = document.getElementById('commandlineContent');
  const commandInputForm = document.getElementById('commandInputForm');
  const commandInput = document.getElementById('commandInput');
  const modeHintEl = document.getElementById('modeHint');

  if (mirrorUrlEl) {
    mirrorUrlEl.textContent = location.origin;
    mirrorUrlEl.href = location.origin;
  }

  let socket = null;
  let paused = false;
  let lastRendered = '';
  let refreshAfterSendTimers = [];

  function setStatus(text, state = '') {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.state = state;
  }

  function setFollowMode(nextPaused) {
    paused = Boolean(nextPaused);
    if (followBtn) {
      followBtn.textContent = paused ? 'Resume' : 'Pause';
      followBtn.dataset.mode = paused ? 'pause' : 'live';
      followBtn.setAttribute('aria-pressed', String(paused));
    }
    updateModeHint();
    if (!paused) {
      scrollToBottom();
    }
  }

  function updateModeHint(deviceStatus = '') {
    if (!modeHintEl) return;
    modeHintEl.textContent = paused
      ? `Paused${deviceStatus ? ` · ${deviceStatus}` : ''}`
      : deviceStatus || 'Live';
  }

  function getViewport() {
    return commandlineViewport;
  }

  function getMaxScroll(viewport = getViewport()) {
    if (!viewport) return 0;
    return Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  }

  function scrollToBottom() {
    const viewport = getViewport();
    if (!viewport) return;
    viewport.scrollTop = getMaxScroll(viewport);
  }

  function restoreScroll(oldTop, oldMaxScroll) {
    const viewport = getViewport();
    if (!viewport) return;
    if (paused) {
      const nextMaxScroll = getMaxScroll(viewport);
      if (oldMaxScroll > 0 && nextMaxScroll > 0) {
        const ratio = Math.min(1, Math.max(0, oldTop / oldMaxScroll));
        viewport.scrollTop = ratio * nextMaxScroll;
      } else {
        viewport.scrollTop = Math.min(oldTop, nextMaxScroll);
      }
      return;
    }
    scrollToBottom();
  }

  function extractRendered(payload) {
    if (!payload || typeof payload !== 'object') {
      return '';
    }
    if (typeof payload.rendered === 'string') {
      return payload.rendered;
    }
    if (payload.ui && typeof payload.ui.rendered === 'string') {
      return payload.ui.rendered;
    }
    return '';
  }

  function extractDeviceStatus(payload) {
    if (!payload || typeof payload !== 'object') return '';
    if (typeof payload.status === 'string' && payload.status.trim()) {
      return payload.status.trim();
    }
    if (payload.ui && typeof payload.ui.status === 'string' && payload.ui.status.trim()) {
      return payload.ui.status.trim();
    }
    return '';
  }

  function syncBrowserInput(payload) {
    if (!commandInput) return;
    const ui = payload?.ui && typeof payload.ui === 'object' ? payload.ui : null;
    const deviceInputText = typeof ui?.inputText === 'string' ? ui.inputText : '';
    const devicePlaceholder = typeof ui?.inputPlaceholder === 'string' ? ui.inputPlaceholder : '';
    const deviceMode = typeof ui?.mode === 'string' ? ui.mode : '';

    if (document.activeElement !== commandInput) {
      commandInput.value = deviceInputText;
    }

    if (devicePlaceholder) {
      commandInput.placeholder = devicePlaceholder;
    } else if (deviceMode === 'login') {
      commandInput.placeholder = 'Type your API key...';
    } else {
      commandInput.placeholder = 'Type a command for the device...';
    }
  }

  function renderCommandLine(payload) {
    const rendered = extractRendered(payload);
    const deviceStatus = extractDeviceStatus(payload);

    if (rendered !== lastRendered && commandlineContent) {
      const viewport = getViewport();
      const oldTop = viewport ? viewport.scrollTop : 0;
      const oldMaxScroll = getMaxScroll(viewport);

      lastRendered = rendered;
      commandlineContent.textContent = rendered || 'Waiting for device output…';
      commandlineContent.classList.toggle('commandline-empty', !rendered);
      restoreScroll(oldTop, oldMaxScroll);
    }

    syncBrowserInput(payload);
    updateModeHint(deviceStatus);
  }

  function applyConfig(cfg) {
    if (workspaceEl) workspaceEl.textContent = cfg?.workspace || '';
    if (modelEl) modelEl.textContent = cfg?.piDefaultModel || 'unknown';
    if (providerEl) providerEl.textContent = cfg?.piDefaultProvider || 'unknown';
  }

  function loadConfig() {
    return fetch('/api/config')
      .then((res) => res.json())
      .then(applyConfig)
      .catch(() => {});
  }

  function loadDeviceUi() {
    return fetch('/api/device-ui')
      .then((res) => res.json())
      .then((payload) => {
        renderCommandLine(payload);
      })
      .catch(() => {});
  }

  function clearScheduledRefreshes() {
    for (const timer of refreshAfterSendTimers) {
      window.clearTimeout(timer);
    }
    refreshAfterSendTimers = [];
  }

  function scheduleDeviceRefresh() {
    clearScheduledRefreshes();
    for (const delay of [80, 240, 520]) {
      refreshAfterSendTimers.push(
        window.setTimeout(() => {
          loadDeviceUi().catch(() => {});
        }, delay),
      );
    }
  }

  function sendBrowserInput(data, { refresh = false } = {}) {
    const text = String(data || '');
    if (!text) {
      return false;
    }
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setStatus('Not connected', 'warn');
      return false;
    }
    socket.send(JSON.stringify({ type: 'input', data: text }));
    if (refresh) {
      scheduleDeviceRefresh();
    }
    return true;
  }

  function sendBrowserCommand() {
    return sendBrowserInput('\r', { refresh: true });
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws/terminal`);

    socket.addEventListener('open', () => {
      setStatus('Connected', 'ok');
      loadDeviceUi().catch(() => {});
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'state') {
        renderCommandLine(msg.payload || {});
      }
    });

    socket.addEventListener('close', () => {
      setStatus('Reconnecting…', 'warn');
      window.setTimeout(connect, 1000);
    });

    socket.addEventListener('error', () => {
      setStatus('Connection error', 'bad');
    });
  }

  if (followBtn) {
    followBtn.addEventListener('click', () => {
      setFollowMode(!paused);
    });
  }

  if (commandInputForm) {
    commandInputForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (sendBrowserCommand()) {
        if (commandInput) {
          commandInput.value = '';
          commandInput.focus();
        }
      }
    });
  }

  if (commandInput) {
    commandInput.addEventListener('keydown', (ev) => {
      if (ev.defaultPrevented) return;
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

      const keyMap = {
        ArrowUp: '\u001b[A',
        ArrowDown: '\u001b[B',
        ArrowRight: '\u001b[C',
        ArrowLeft: '\u001b[D',
        Home: '\u001b[H',
        End: '\u001b[F',
        PageUp: '\u001b[5~',
        PageDown: '\u001b[6~',
        Escape: '\u001b',
        Tab: '\t',
        Backspace: '\u007f',
        Delete: '\u001b[3~',
      };

      if (ev.key === 'Enter') {
        ev.preventDefault();
        if (sendBrowserCommand()) {
          commandInput.value = '';
          commandInput.focus();
        }
        return;
      }

      const seq = keyMap[ev.key];
      if (seq) {
        ev.preventDefault();
        sendBrowserInput(seq);
        return;
      }

      if (ev.key.length === 1) {
        // Let the character appear locally, then mirror it to the shared shell.
        window.requestAnimationFrame(() => {
          if (commandInput && document.activeElement === commandInput) {
            sendBrowserInput(ev.key);
          }
        });
      }
    });
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const target = ev.target;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
      return;
    }

    const viewport = getViewport();
    if (!viewport) return;

    if (ev.key === ' ') {
      setFollowMode(!paused);
      ev.preventDefault();
      return;
    }

    if (ev.key === 'ArrowUp') {
      setFollowMode(true);
      viewport.scrollTop = Math.max(0, viewport.scrollTop - 20);
      ev.preventDefault();
      return;
    }
    if (ev.key === 'ArrowDown') {
      setFollowMode(true);
      viewport.scrollTop = Math.min(getMaxScroll(viewport), viewport.scrollTop + 20);
      ev.preventDefault();
      return;
    }
    if (ev.key === 'PageUp') {
      setFollowMode(true);
      viewport.scrollTop = Math.max(0, viewport.scrollTop - viewport.clientHeight);
      ev.preventDefault();
      return;
    }
    if (ev.key === 'PageDown') {
      setFollowMode(true);
      viewport.scrollTop = Math.min(getMaxScroll(viewport), viewport.scrollTop + viewport.clientHeight);
      ev.preventDefault();
      return;
    }
    if (ev.key === 'Home') {
      setFollowMode(true);
      viewport.scrollTop = 0;
      ev.preventDefault();
      return;
    }
    if (ev.key === 'End') {
      setFollowMode(false);
      scrollToBottom();
      ev.preventDefault();
    }
  }, { passive: false });

  if (commandlineViewport) {
    commandlineViewport.addEventListener('wheel', () => {
      if (!paused) {
        setFollowMode(true);
      }
    }, { passive: true });
  }

  updateModeHint();
  loadConfig();
  loadDeviceUi();
  connect();
  if (commandInput) {
    window.setTimeout(() => commandInput.focus(), 0);
  }
})();
