(() => {
  const statusEl = document.getElementById('status');
  const followBtn = document.getElementById('follow-live');
  const workspaceEl = document.getElementById('workspace');
  const modelEl = document.getElementById('pi-model');
  const providerEl = document.getElementById('pi-provider');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const transcriptViewport = document.getElementById('transcriptViewport');
  const transcriptContent = document.getElementById('transcriptContent');
  const transcriptEmpty = document.getElementById('transcriptEmpty');
  const modeHintEl = document.getElementById('modeHint');

  if (mirrorUrlEl) {
    mirrorUrlEl.textContent = location.origin;
    mirrorUrlEl.href = location.origin;
  }

  let socket = null;
  let paused = false;
  let scrollDirection = 1; // 1 = down, -1 = up
  let scrollSpeed = 1; // 1..10
  let serverStateApplied = false;
  let lastMessagesSignature = '';
  let lastFrameTime = 0;
  let animationFrameId = null;

  function getViewport() {
    return transcriptViewport;
  }

  function getMaxScroll(viewport = getViewport()) {
    if (!viewport) return 0;
    return Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  }

  function updateFollowButton() {
    if (!followBtn) return;
    followBtn.textContent = paused ? 'Resume' : 'Pause';
    followBtn.dataset.mode = paused ? 'pause' : 'live';
    followBtn.setAttribute('aria-pressed', String(paused));
  }

  function updateModeHint() {
    if (!modeHintEl) return;
    const directionLabel = scrollDirection > 0 ? '↓' : '↑';
    modeHintEl.textContent = `${paused ? 'Paused' : 'Live'} ${directionLabel} · x${scrollSpeed}`;
  }

  function setStatus(text, state = '') {
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.dataset.state = state;
  }

  function setPaused(nextPaused, { fromServer = false } = {}) {
    paused = Boolean(nextPaused);
    if (!fromServer) {
      serverStateApplied = true;
    }
    updateFollowButton();
    updateModeHint();
    if (!paused) {
      snapToEdge();
    }
  }

  function setDirection(nextDirection) {
    scrollDirection = nextDirection >= 0 ? 1 : -1;
    updateModeHint();
    if (!paused) {
      snapToEdge();
    }
  }

  function cycleSpeed() {
    scrollSpeed = scrollSpeed >= 10 ? 1 : scrollSpeed + 1;
    updateModeHint();
  }

  function togglePause() {
    setPaused(!paused);
  }

  function snapToEdge() {
    const viewport = getViewport();
    if (!viewport) return;
    viewport.scrollTop = scrollDirection > 0 ? getMaxScroll(viewport) : 0;
  }

  function buildTranscriptEntries(messages) {
    if (!transcriptContent) return;
    transcriptContent.innerHTML = '';

    if (!Array.isArray(messages) || messages.length === 0) {
      if (transcriptEmpty) {
        transcriptEmpty.hidden = false;
      }
      transcriptContent.appendChild(transcriptEmpty);
      return;
    }

    if (transcriptEmpty) {
      transcriptEmpty.hidden = true;
    }

    for (const message of messages) {
      const entry = document.createElement('div');
      entry.className = `transcript-entry transcript-entry-${message.kind === 'user' ? 'user' : 'output'}`;

      const label = document.createElement('div');
      label.className = 'transcript-label';
      label.textContent = message.kind === 'user' ? 'You' : 'AgentZero';

      const body = document.createElement('div');
      body.className = 'transcript-body';
      body.textContent = message?.text != null ? String(message.text) : '';

      entry.appendChild(label);
      entry.appendChild(body);
      transcriptContent.appendChild(entry);
    }
  }

  function restoreScrollAfterRender(oldTop, oldMaxScroll) {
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

    snapToEdge();
  }

  function getMessagesFromState(payload) {
    if (!payload || typeof payload !== 'object') return [];
    if (Array.isArray(payload.allMessages)) return payload.allMessages;
    if (Array.isArray(payload.messages)) return payload.messages;
    return [];
  }

  function renderState(payload) {
    const messages = getMessagesFromState(payload);
    const signature = JSON.stringify(
      messages.map((message) => [message?.kind || '', message?.text || '']),
    );

    const viewport = getViewport();
    const oldTop = viewport ? viewport.scrollTop : 0;
    const oldMaxScroll = getMaxScroll(viewport);

    if (signature !== lastMessagesSignature) {
      buildTranscriptEntries(messages);
      lastMessagesSignature = signature;
      restoreScrollAfterRender(oldTop, oldMaxScroll);
    }

    if (!serverStateApplied && payload && typeof payload.followLive === 'boolean') {
      paused = !payload.followLive;
      updateFollowButton();
      updateModeHint();
      serverStateApplied = true;
    }
  }

  function tick(timestamp) {
    if (!lastFrameTime) {
      lastFrameTime = timestamp;
    }
    const deltaMs = timestamp - lastFrameTime;
    lastFrameTime = timestamp;

    if (!paused) {
      const viewport = getViewport();
      if (viewport) {
        const maxScroll = getMaxScroll(viewport);
        const pixelsPerSecond = 20 + scrollSpeed * 14;
        const delta = (pixelsPerSecond * deltaMs) / 1000;

        if (scrollDirection > 0) {
          viewport.scrollTop = Math.min(maxScroll, viewport.scrollTop + delta);
        } else {
          viewport.scrollTop = Math.max(0, viewport.scrollTop - delta);
        }
      }
    }

    animationFrameId = window.requestAnimationFrame(tick);
  }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${proto}//${location.host}/ws/terminal`);

    socket.addEventListener('open', () => {
      setStatus('Connected', 'ok');
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }

      if (msg.type === 'state') {
        renderState(msg.payload || {});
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

  function loadConfig() {
    return fetch('/api/config')
      .then((res) => res.json())
      .then((cfg) => {
        if (workspaceEl) workspaceEl.textContent = cfg.workspace || '';
        if (modelEl) modelEl.textContent = cfg.piDefaultModel || 'unknown';
        if (providerEl) providerEl.textContent = cfg.piDefaultProvider || 'unknown';
      })
      .catch(() => {});
  }

  if (followBtn) {
    followBtn.addEventListener('click', () => togglePause());
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.defaultPrevented) return;
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    const target = ev.target;
    if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) {
      return;
    }

    if (ev.key === 'ArrowUp') {
      setDirection(-1);
      ev.preventDefault();
      return;
    }
    if (ev.key === 'ArrowDown') {
      setDirection(1);
      ev.preventDefault();
      return;
    }
    if (ev.key === ' ' || ev.key === 'Spacebar') {
      togglePause();
      ev.preventDefault();
      return;
    }
    if (ev.key === '+' || ev.key === '=' || ev.key === 'Add') {
      cycleSpeed();
      ev.preventDefault();
    }
  }, { passive: false });

  if (transcriptViewport) {
    transcriptViewport.addEventListener('wheel', () => {
      if (!paused) {
        setPaused(true);
      }
    }, { passive: true });
  }

  updateFollowButton();
  updateModeHint();
  loadConfig();
  connect();
  animationFrameId = window.requestAnimationFrame(tick);
})();
