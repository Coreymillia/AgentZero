const blessed = require('blessed');

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -\/]*[@-~]/g;

function stripAnsi(text) {
  return String(text || '').replace(ANSI_ESCAPE_RE, '');
}

function normalizeOutput(text) {
  return stripAnsi(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

function formatHeader(cwd, status) {
  const safeCwd = cwd || '';
  const safeStatus = status || 'idle';
  return `AgentZero | cwd: ${safeCwd} | ${safeStatus}`;
}

function startDeviceUi({ cwd = '', onSubmit, onResize, onExit } = {}) {
  const screen = blessed.screen({
    smartCSR: true,
    fullUnicode: true,
    warnings: false,
    dockBorders: true,
    title: 'AgentZero',
  });

  let currentCwd = cwd;
  let currentStatus = 'running';

  const headerBox = blessed.box({
    top: 0,
    left: 0,
    width: '100%',
    height: 1,
    tags: false,
    style: {
      fg: 'white',
      bg: 'blue',
    },
  });

  const promptLabel = blessed.box({
    top: 1,
    left: 0,
    width: 4,
    height: 1,
    content: 'pi> ',
    tags: false,
    style: {
      fg: 'green',
      bg: 'default',
    },
  });

  const inputBox = blessed.textbox({
    top: 1,
    left: 4,
    width: '100%-4',
    height: 1,
    inputOnFocus: true,
    keys: true,
    mouse: true,
    style: {
      fg: 'white',
      bg: 'default',
      focus: {
        fg: 'white',
        bg: 'default',
      },
    },
  });

  const outputBox = blessed.log({
    top: 2,
    left: 0,
    width: '100%',
    height: '100%-2',
    tags: false,
    scrollback: 4000,
    keys: true,
    mouse: true,
    alwaysScroll: true,
    scrollbar: {
      ch: ' ',
      track: {
        bg: 'gray',
      },
      style: {
        bg: 'white',
      },
    },
    style: {
      fg: 'white',
      bg: 'default',
    },
  });

  function renderHeader() {
    headerBox.setContent(formatHeader(currentCwd, currentStatus));
  }

  function appendOutput(text) {
    const normalized = normalizeOutput(text);
    if (!normalized) return;
    const lines = normalized.split('\n');
    for (const line of lines) {
      outputBox.log(line);
    }
    screen.render();
  }

  function setStatus(status) {
    currentStatus = status || 'running';
    renderHeader();
    screen.render();
  }

  function setCwd(nextCwd) {
    currentCwd = nextCwd || '';
    renderHeader();
    screen.render();
  }

  function focusInput() {
    inputBox.focus();
    screen.render();
  }

  function destroy() {
    try {
      screen.destroy();
    } catch {
      // ignore cleanup errors
    }
  }

  function submitCurrentValue() {
    const value = typeof inputBox.getValue === 'function'
      ? inputBox.getValue()
      : String(inputBox.value || inputBox.getContent() || '');
    if (typeof onSubmit === 'function') {
      onSubmit(value);
    }
    if (typeof inputBox.clearValue === 'function') {
      inputBox.clearValue();
    } else {
      inputBox.setValue('');
    }
    screen.render();
    inputBox.focus();
  }

  inputBox.on('submit', submitCurrentValue);
  inputBox.key('enter', submitCurrentValue);
  inputBox.on('keypress', () => {
    screen.render();
  });

  screen.key(['C-c'], () => {
    if (typeof onExit === 'function') {
      onExit();
    }
    destroy();
    process.exit(0);
  });

  screen.on('resize', () => {
    if (typeof onResize === 'function') {
      onResize(screen.width, screen.height);
    }
    screen.render();
  });

  screen.append(headerBox);
  screen.append(promptLabel);
  screen.append(inputBox);
  screen.append(outputBox);
  renderHeader();
  screen.render();
  focusInput();

  return {
    appendOutput,
    setStatus,
    setCwd,
    focusInput,
    destroy,
    screen,
    inputBox,
    outputBox,
  };
}

module.exports = {
  startDeviceUi,
};
