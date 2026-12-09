(() => {
  const statusEl = document.getElementById('status');
  const filesEl = document.getElementById('files');
  const workspaceEl = document.getElementById('workspace');
  const mirrorUrlEl = document.getElementById('mirror-url');
  const uploadEl = document.getElementById('upload');
  const refreshBtn = document.getElementById('refresh');
  const termEl = document.getElementById('terminal');

  mirrorUrlEl.textContent = location.origin;
  mirrorUrlEl.href = location.origin;

  const term = new Terminal({
    cursorBlink: true,
    fontFamily: 'Menlo, Consolas, monospace',
    fontSize: 14,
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

  term.onData(sendInput);
  window.addEventListener('resize', () => {
    fit.fit();
    sendResize();
  });

  async function loadConfig() {
    const res = await fetch('/api/config');
    const cfg = await res.json();
    workspaceEl.textContent = cfg.workspace;
  }

  function fmtSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  async function refreshFiles() {
    const res = await fetch('/api/files');
    const data = await res.json();
    filesEl.innerHTML = '';
    if (!data.ok) {
      filesEl.innerHTML = `<li class="empty">${data.error || 'Failed to load files'}</li>`;
      return;
    }

    if (!data.files.length) {
      filesEl.innerHTML = '<li class="empty">No files yet</li>';
      return;
    }

    for (const file of data.files.sort((a, b) => a.name.localeCompare(b.name))) {
      const li = document.createElement('li');
      li.className = 'file-row';
      const label = document.createElement('div');
      label.className = 'file-label';
      label.innerHTML = `<strong>${file.name}</strong><span>${file.type}</span>`;
      const meta = document.createElement('div');
      meta.className = 'file-meta';
      meta.textContent = file.type === 'file' ? fmtSize(file.size) : 'folder';
      const actions = document.createElement('div');
      actions.className = 'file-actions';

      if (file.type === 'file') {
        const link = document.createElement('a');
        link.href = `/api/download?path=${encodeURIComponent(file.path)}`;
        link.textContent = 'Download';
        actions.appendChild(link);
      }

      li.append(label, meta, actions);
      filesEl.appendChild(li);
    }
  }

  uploadEl.addEventListener('change', async () => {
    if (!uploadEl.files.length) return;
    const form = new FormData();
    for (const file of uploadEl.files) {
      form.append('file', file, file.name);
    }
    const res = await fetch('/api/upload', { method: 'POST', body: form });
    const data = await res.json();
    if (!data.ok) {
      term.writeln(`\r\n[upload failed] ${data.error || 'Unknown error'}\r\n`);
      return;
    }
    uploadEl.value = '';
    await refreshFiles();
    term.writeln(`\r\n[uploaded ${data.files.length} file(s)]\r\n`);
  });

  refreshBtn.addEventListener('click', refreshFiles);

  loadConfig().catch(() => {});
  refreshFiles().catch(() => {
    filesEl.innerHTML = '<li class="empty">Unable to load file list</li>';
  });
  connectTerminal();
})();
