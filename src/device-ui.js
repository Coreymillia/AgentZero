class DeviceUi {
  constructor() {
    this.root = null;
    this.output = null;
    this.status = '';
    this.mode = 'chat';
    this.inputText = '';
    this.inputPlaceholder = '';
    this.messages = [];
    this.scrollOffset = 0;
    this.rendered = '';
    this.lastRendered = '';
  }

  mount(output) {
    if (!output || typeof output.write !== 'function') {
      return false;
    }
    this.output = output;
    this.render();
    return true;
  }

  setStatus(text) {
    this.status = text ? String(text) : '';
    this.render();
  }

  setMode(mode) {
    this.mode = mode ? String(mode) : 'chat';
    this.render();
  }

  setInputPlaceholder(text) {
    this.inputPlaceholder = text ? String(text) : '';
    this.render();
  }

  setInputText(text) {
    this.inputText = text ? String(text) : '';
    this.render();
  }

  appendInputText(text) {
    if (text == null || text === '') {
      return;
    }
    this.inputText += String(text);
    this.render();
  }

  clearInputText() {
    this.inputText = '';
    this.render();
  }

  consumeInputText() {
    const value = this.inputText;
    this.inputText = '';
    this.render();
    return value;
  }

  appendOutput(text) {
    const value = text == null ? '' : String(text);
    this.messages.push({ kind: 'output', text: value });
    this.scrollOffset = 0;
    this.render();
  }

  appendUserMessage(text) {
    const value = text == null ? '' : String(text);
    this.messages.push({ kind: 'user', text: value });
    this.scrollOffset = 0;
    this.render();
  }

  getVisibleMessages(limit = 12) {
    const safeLimit = Math.max(0, Number(limit) || 0);
    if (safeLimit === 0) {
      return [];
    }
    const end = Math.max(0, this.messages.length - this.scrollOffset);
    const start = Math.max(0, end - safeLimit);
    return this.messages.slice(start, end);
  }

  snapshot(limit = 12) {
    return {
      status: this.status,
      mode: this.mode,
      inputText: this.inputText,
      inputPlaceholder: this.inputPlaceholder,
      scrollOffset: this.scrollOffset,
      messages: this.getVisibleMessages(limit),
    };
  }

  render(limit = 12) {
    const snapshot = this.snapshot(limit);
    const lines = [];
    lines.push('AgentZero');
    lines.push(`STATUS: ${snapshot.status || 'idle'}`);
    lines.push(`MODE: ${snapshot.mode}`);
    lines.push(
      `INPUT: ${snapshot.inputPlaceholder ? `${snapshot.inputPlaceholder}: ` : ''}${snapshot.inputText}`,
    );
    lines.push('');

    for (const message of snapshot.messages) {
      const prefix = message.kind === 'user' ? '> ' : '< ';
      const messageLines = String(message.text || '').split(/\r?\n/);
      messageLines.forEach((line, index) => {
        lines.push(index === 0 ? `${prefix}${line}` : `  ${line}`);
      });
    }

    this.rendered = lines.join('\n');
    if (this.output && this.rendered !== this.lastRendered) {
      const frame = `\x1b[2J\x1b[H${this.rendered}\n`;
      this.output.write(frame);
      this.lastRendered = this.rendered;
    }
    return this.rendered;
  }

  scrollUp(lines = 1) {
    this.scrollOffset = Math.max(0, this.scrollOffset + Math.max(0, Number(lines) || 0));
    this.render();
  }

  scrollDown(lines = 1) {
    this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(0, Number(lines) || 0));
    this.render();
  }

  scrollPageUp() {
    this.scrollUp(8);
  }

  scrollPageDown() {
    this.scrollDown(8);
  }

  destroy() {
    this.root = null;
    this.output = null;
    this.status = '';
    this.mode = 'chat';
    this.inputText = '';
    this.inputPlaceholder = '';
    this.messages = [];
    this.scrollOffset = 0;
    this.rendered = '';
    this.lastRendered = '';
  }
}

module.exports = { DeviceUi };
