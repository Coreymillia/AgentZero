(() => {
  const statusEl = document.getElementById('status');
  const followBtn = document.getElementById('follow-live');
  const workspaceEl = document.getElementById('workspace');
  const modelEl = document.getElementById('pi-model');
  const providerEl = document.getElementById('pi-provider');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const termEl = document.getElementById('terminal');
  const modeHintEl = document.getElementById('modeHint');
  const transcriptEl = document.getElementById('transcript');
  const transcriptStatusEl = document.getElementById('transcript-status');
  const transcriptFollowBtn = document.getElementById('transcript-follow');
  const filesListEl = document.getElementById('files-list');
  const filesPathEl = document.getElementById('files-path');
  const filesStatusEl = document.getElementById('files-status');
  const filesRefreshBtn = document.getElementById('files-refresh');
  const filesUpBtn = document.getElementById('files-up');
  const uploadInputEl = document.getElementById('upload-input');
  const uploadButtonEl = document.getElementById('upload-button');
  const uploadDropEl = document.getElementById('upload-drop');
  const qrOpenBtn = document.getElementById('qr-open');
  const qrModal = document.getElementById('qr-modal');
  const qrCloseBtn = document.getElementById('qr-close');
  const qrWebuiEl = document.getElementById('qr-webui');
  const qrWebuiUrlEl = document.getElementById('qr-webui-url');
  const qrGithubEl = document.getElementById('qr-github');
  const qrGithubUrlEl = document.getElementById('qr-github-url');
  const GITHUB_REPO_URL = 'https://github.com/Coreymillia/AgentZero';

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
  let transcriptFollow = true;
  let transcriptLastSignature = '';
  let transcriptLoading = false;
  let transcriptEtag = '';
  let currentWorkspacePath = '';
  let filesLoading = false;
  let webuiQrUrl = `${location.origin}/`;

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

  function updateTranscriptFollowButton() {
    if (!transcriptFollowBtn) return;
    transcriptFollowBtn.textContent = transcriptFollow ? 'Pause' : 'Resume';
    transcriptFollowBtn.dataset.mode = transcriptFollow ? 'live' : 'pause';
    transcriptFollowBtn.setAttribute('aria-pressed', String(!transcriptFollow));
  }

  function scrollTranscriptToBottom() {
    if (!transcriptEl) return;
    transcriptEl.scrollTop = transcriptEl.scrollHeight;
  }

  function renderTranscript(payload) {
    if (!transcriptEl || !payload || !Array.isArray(payload.blocks)) return;
    const signature = `${payload.session || ''}|${JSON.stringify(payload.blocks)}`;
    if (signature === transcriptLastSignature) return;
    transcriptLastSignature = signature;
    const wasAtBottom = transcriptFollow
      || transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 32;
    const oldScrollTop = transcriptEl.scrollTop;
    const fragment = document.createDocumentFragment();
    if (!payload.blocks.length) {
      const empty = document.createElement('div');
      empty.className = 'transcript-empty';
      empty.textContent = 'No messages in the active session yet.';
      fragment.appendChild(empty);
    } else {
      for (const block of payload.blocks) {
        const item = document.createElement('div');
        const styleName = String(block.style || 'assistant').replace(/[^a-z0-9_-]/gi, '');
        item.className = `transcript-block style-${styleName || 'assistant'}`;
        item.textContent = block.text == null ? '' : String(block.text);
        fragment.appendChild(item);
      }
    }
    transcriptEl.replaceChildren(fragment);
    if (wasAtBottom && transcriptFollow) {
      scrollTranscriptToBottom();
    } else {
      transcriptEl.scrollTop = oldScrollTop;
    }
    if (transcriptStatusEl) {
      transcriptStatusEl.textContent = payload.blocks.length
        ? `${payload.blocks.length} entries`
        : (payload.session ? 'No messages yet' : 'No session yet');
    }
  }

  function loadTranscript() {
    if (!transcriptEl || transcriptLoading || document.visibilityState === 'hidden') return;
    transcriptLoading = true;
    const headers = transcriptEtag ? { 'If-None-Match': transcriptEtag } : {};
    fetch('/api/transcript', { cache: 'no-store', headers })
      .then((res) => {
        const nextEtag = res.headers.get('ETag');
        if (nextEtag) transcriptEtag = nextEtag;
        if (res.status === 304) return null;
        return res.json();
      })
      .then((payload) => {
        if (payload && payload.ok) renderTranscript(payload);
      })
      .catch(() => {
        if (transcriptStatusEl) transcriptStatusEl.textContent = 'Unavailable';
      })
      .finally(() => {
        transcriptLoading = false;
      });
  }

  function formatBytes(value) {
    const size = Number(value) || 0;
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${(size / 1024).toFixed(size < 10240 ? 1 : 0)} KB`;
    if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    return `${(size / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }

  function setFilesStatus(text) {
    if (filesStatusEl) filesStatusEl.textContent = text;
  }

  function renderFiles(payload) {
    const normalizedPath = payload.path || '';
    currentWorkspacePath = normalizedPath;
    if (filesPathEl) filesPathEl.textContent = normalizedPath ? `/${normalizedPath}` : '/';
    if (filesUpBtn) filesUpBtn.disabled = !normalizedPath;
    if (!filesListEl) return;
    filesListEl.replaceChildren();

    const files = Array.isArray(payload.files) ? payload.files.slice() : [];
    files.sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
      return String(a.name).localeCompare(String(b.name));
    });
    if (!files.length) {
      const empty = document.createElement('div');
      empty.className = 'files-empty';
      empty.textContent = 'Empty folder';
      filesListEl.appendChild(empty);
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const entry of files) {
      const row = document.createElement('div');
      row.className = 'file-row';
      if (entry.type === 'directory') {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'file-name dir-name';
        button.textContent = `▸ ${entry.name}/`;
        button.title = entry.path;
        button.addEventListener('click', () => loadFiles(entry.path));
        row.appendChild(button);
      } else if (entry.type === 'file') {
        const link = document.createElement('a');
        link.className = 'file-name';
        link.href = `/api/download?path=${encodeURIComponent(entry.path)}`;
        link.textContent = `↓ ${entry.name}`;
        link.title = `Download ${entry.name}`;
        link.setAttribute('download', entry.name);
        row.appendChild(link);
        const meta = document.createElement('span');
        meta.className = 'file-meta';
        meta.textContent = formatBytes(entry.size);
        meta.title = new Date(entry.mtimeMs).toLocaleString();
        row.appendChild(meta);
      } else {
        const label = document.createElement('span');
        label.className = 'file-name';
        label.textContent = entry.name;
        row.appendChild(label);
      }
      fragment.appendChild(row);
    }
    filesListEl.appendChild(fragment);
  }

  function loadFiles(relPath = currentWorkspacePath) {
    if (!filesListEl || filesLoading) return;
    filesLoading = true;
    setFilesStatus('Loading…');
    fetch(`/api/files?path=${encodeURIComponent(relPath || '')}`, { cache: 'no-store' })
      .then((res) => res.json())
      .then((payload) => {
        if (!payload || !payload.ok) throw new Error((payload && payload.error) || 'Failed to list files');
        renderFiles(payload);
        setFilesStatus(`${payload.files.length} items`);
      })
      .catch((err) => {
        setFilesStatus(err.message || 'Error');
        if (filesListEl) {
          filesListEl.replaceChildren();
          const error = document.createElement('div');
          error.className = 'files-error';
          error.textContent = err.message || 'Failed to list files';
          filesListEl.appendChild(error);
        }
      })
      .finally(() => {
        filesLoading = false;
      });
  }

  function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    setFilesStatus(`Uploading ${files.length}…`);
    const form = new FormData();
    for (const file of files) form.append('file', file, file.name);
    fetch(`/api/upload?path=${encodeURIComponent(currentWorkspacePath)}`, { method: 'POST', body: form })
      .then((res) => res.json())
      .then((payload) => {
        if (!payload || !payload.ok) {
          const message = payload && (payload.error || (payload.errors || []).join(', '));
          throw new Error(message || 'Upload failed');
        }
        setFilesStatus(`Uploaded ${files.length}`);
        loadFiles(currentWorkspacePath);
      })
      .catch((err) => {
        setFilesStatus(err.message || 'Upload failed');
      });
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
        if (Array.isArray(cfg.browserUrls) && cfg.browserUrls.length) {
          const lanUrl = cfg.browserUrls.find((url) => !url.includes('127.0.0.1') && !url.includes('localhost'));
          webuiQrUrl = lanUrl || cfg.browserUrls[0] || webuiQrUrl;
        }
      })
      .catch(() => {});
  }

  function sendInput(data) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({ type: 'input', data }));
  }

  function createQrSvg(text) {
    if (typeof window.qrcode !== 'function') return null;
    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(text);
      qr.make();
      return qr.createSvgTag({
        cellSize: 8,
        margin: 32,
        scalable: true,
        alt: { text: `QR code for ${text}` },
      });
    } catch {
      return null;
    }
  }

  function renderQrInto(target, text) {
    if (!target) return;
    const svg = createQrSvg(text);
    if (!svg) {
      target.textContent = 'QR generator unavailable';
      return;
    }
    target.innerHTML = svg;
  }

  function populateQrModal() {
    const webuiUrl = webuiQrUrl || `${location.origin}/`;
    renderQrInto(qrWebuiEl, webuiUrl);
    renderQrInto(qrGithubEl, GITHUB_REPO_URL);
    if (qrWebuiUrlEl) {
      qrWebuiUrlEl.textContent = webuiUrl;
      qrWebuiUrlEl.href = webuiUrl;
    }
    if (qrGithubUrlEl) {
      qrGithubUrlEl.textContent = GITHUB_REPO_URL;
      qrGithubUrlEl.href = GITHUB_REPO_URL;
    }
  }

  function openQrModal() {
    if (!qrModal) return;
    populateQrModal();
    qrModal.hidden = false;
    if (qrCloseBtn) qrCloseBtn.focus();
  }

  function closeQrModal() {
    if (!qrModal || qrModal.hidden) return;
    qrModal.hidden = true;
    term.focus();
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

  if (transcriptFollowBtn) {
    transcriptFollowBtn.addEventListener('click', () => {
      transcriptFollow = !transcriptFollow;
      updateTranscriptFollowButton();
      if (transcriptFollow) scrollTranscriptToBottom();
    });
  }

  if (transcriptEl) {
    transcriptEl.addEventListener('scroll', () => {
      const nearBottom = transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight < 24;
      if (nearBottom !== transcriptFollow) {
        transcriptFollow = nearBottom;
        updateTranscriptFollowButton();
      }
    });
  }

  if (filesRefreshBtn) {
    filesRefreshBtn.addEventListener('click', () => loadFiles(currentWorkspacePath));
  }

  if (filesUpBtn) {
    filesUpBtn.addEventListener('click', () => {
      if (!currentWorkspacePath) return;
      const parts = currentWorkspacePath.split('/').filter(Boolean);
      parts.pop();
      loadFiles(parts.join('/'));
    });
  }

  if (uploadButtonEl && uploadInputEl) {
    uploadButtonEl.addEventListener('click', () => uploadInputEl.click());
    uploadInputEl.addEventListener('change', () => {
      uploadFiles(uploadInputEl.files);
      uploadInputEl.value = '';
    });
  }

  if (qrOpenBtn) {
    qrOpenBtn.addEventListener('click', openQrModal);
  }
  if (qrCloseBtn) {
    qrCloseBtn.addEventListener('click', closeQrModal);
  }
  if (qrModal) {
    qrModal.addEventListener('click', (event) => {
      if (event.target === qrModal) closeQrModal();
    });
  }
  window.addEventListener('keydown', (event) => {
    if (!qrModal || qrModal.hidden) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeQrModal();
    }
  }, true);
  window.addEventListener('keydown', (event) => {
    if (event.altKey && event.shiftKey && event.code === 'KeyQ') {
      event.preventDefault();
      openQrModal();
    }
  }, true);

  if (uploadDropEl) {
    const stopDrag = (event) => {
      event.preventDefault();
      event.stopPropagation();
    };
    uploadDropEl.addEventListener('dragover', (event) => {
      stopDrag(event);
      uploadDropEl.classList.add('dragover');
    });
    uploadDropEl.addEventListener('dragleave', (event) => {
      stopDrag(event);
      uploadDropEl.classList.remove('dragover');
    });
    uploadDropEl.addEventListener('drop', (event) => {
      stopDrag(event);
      uploadDropEl.classList.remove('dragover');
      uploadFiles(event.dataTransfer ? event.dataTransfer.files : null);
    });
  }

  termEl.addEventListener('click', () => {
    term.focus();
  });

  loadConfig();
  updateFollowButton();
  updateModeHint();
  updateTranscriptFollowButton();
  loadTranscript();
  loadFiles('');
  window.setInterval(loadTranscript, 1000);
  connect();
})();
