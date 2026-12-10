(() => {
  const statusEl = document.getElementById('status');
  const followBtn = document.getElementById('follow-live');
  const workspaceEl = document.getElementById('workspace');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const termEl = document.getElementById('terminal');
  const filesEl = document.getElementById('files');
  const uploadEl = document.getElementById('upload');
  const refreshBtn = document.getElementById('refresh');
  const filesPathEl = document.getElementById('files-path');

  mirrorUrlEl.textContent = location.origin;
  mirrorUrlEl.href = location.origin;

  let followLive = true;
  let currentPath = '';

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
    socket = new WebSocket(`${proto}//${location.host}/ws/browser`);

    socket.addEventListener('open', () => {
      setStatus('Connected', 'ok');
      term.focus();
      sendResize();
    });

    socket.addEventListener('message', (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === 'state' && msg.data) {
        if (msg.data.launchDir) {
          workspaceEl.textContent = msg.data.launchDir;
        } else if (msg.data.cwd) {
          workspaceEl.textContent = msg.data.cwd;
        }
        if (msg.data.mirrorUrl) {
          mirrorUrlEl.textContent = msg.data.mirrorUrl;
          mirrorUrlEl.href = msg.data.mirrorUrl;
        }
      } else if (msg.type === 'output') {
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

  function parentPath(p) {
    if (!p) return '';
    const parts = p.split('/').filter(Boolean);
    parts.pop();
    return parts.join('/');
  }

  function downloadUrl(filePath) {
    return `${location.origin}/api/download?path=${encodeURIComponent(filePath)}`;
  }

  function uploadUrl() {
    return `${location.origin}/api/upload?path=${encodeURIComponent(currentPath)}`;
  }

  function renderFiles(files = [], pathValue = '') {
    currentPath = pathValue || '';
    if (filesPathEl) {
      filesPathEl.textContent = currentPath || '/';
    }
    filesEl.innerHTML = '';

    const items = [];
    if (currentPath) {
      items.push({ name: '…', type: 'directory', path: parentPath(currentPath), size: 0, mtimeMs: 0, parent: true });
    }
    items.push(...files);

    if (!items.length) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent = 'No files';
      filesEl.appendChild(empty);
      return;
    }

    for (const file of items) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `file-row ${file.type === 'directory' ? 'directory' : 'file'}`;

      const name = document.createElement('span');
      name.className = 'file-label';
      name.textContent = file.parent ? 'Up one level' : file.name;

      const meta = document.createElement('span');
      meta.className = 'file-meta';
      if (file.type === 'directory' || file.parent) {
        meta.textContent = file.parent ? 'folder' : 'directory';
      } else {
        const size = file.size >= 1024 * 1024 ? `${(file.size / (1024 * 1024)).toFixed(1)} MB` : file.size >= 1024 ? `${(file.size / 1024).toFixed(1)} KB` : `${file.size} B`;
        meta.textContent = size;
      }

      btn.appendChild(name);
      btn.appendChild(meta);

      btn.addEventListener('click', () => {
        if (file.type === 'directory' || file.parent) {
          renderFiles([], file.path || '');
          loadFiles(file.path || '');
          return;
        }
        window.open(downloadUrl(file.path), '_blank', 'noopener');
      });

      li.appendChild(btn);
      filesEl.appendChild(li);
    }
  }

  async function loadFiles(pathValue = currentPath) {
    const res = await fetch(`/api/files?path=${encodeURIComponent(pathValue || '')}`);
    const data = await res.json();
    if (!data.ok) {
      return;
    }
    renderFiles(data.files || [], data.path || '');
  }

  async function uploadFiles(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length) return;
    const form = new FormData();
    for (const file of files) {
      form.append('file', file, file.name);
    }
    const res = await fetch(uploadUrl(), { method: 'POST', body: form });
    if (!res.ok) {
      const text = await res.text().catch(() => 'Upload failed');
      setStatus(text || 'Upload failed', 'bad');
      return;
    }
    await loadFiles(currentPath);
  }

  term.attachCustomKeyEventHandler((ev) => {
    if (followLive) return true;
    if (ev.type !== 'keydown') return true;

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

  async function loadSession() {
    const res = await fetch('/api/config');
    const cfg = await res.json();
    workspaceEl.textContent = cfg.workspace;
  }

  followBtn.addEventListener('click', () => {
    setFollowLive(!followLive);
  });

  refreshBtn?.addEventListener('click', () => {
    loadFiles(currentPath).catch(() => {});
  });

  uploadEl?.addEventListener('change', () => {
    uploadFiles(uploadEl.files).then(() => {
      uploadEl.value = '';
    }).catch(() => {
      setStatus('Upload failed', 'bad');
      uploadEl.value = '';
    });
  });

  loadSession().catch(() => {});
  connectTerminal();
  loadFiles('').catch(() => {});
  setFollowLive(true);
})();
