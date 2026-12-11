class DeviceUi {
  constructor(options = {}) {
    this.root = null;
    this.output = null;
    this.status = '';
    this.mode = 'chat';
    this.inputText = '';
    this.inputPlaceholder = '';
    this.messages = [];
    this.scrollOffset = 0;
    this.followLive = true;
    this.rendered = '';
    this.lastRendered = '';
    this.renderTimer = null;
    this.renderDelayMs = 16;
    this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
  }

  mount(output) {
    if (!output || typeof output.write !== 'function') {
      return false;
    }
    this.output = output;
    this.render();
    this.flushRender();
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

  getMaxScrollOffset() {
    return Math.max(0, this.messages.length - 1);
  }

  pushMessage(kind, text) {
    const value = text == null ? '' : String(text);
    this.messages.push({ kind, text: value });

    if (this.followLive) {
      this.scrollOffset = 0;
    } else {
      this.scrollOffset = Math.min(this.scrollOffset + 1, this.getMaxScrollOffset());
    }

    this.render();
  }

  appendOutput(text) {
    this.pushMessage('output', text);
  }

  appendUserMessage(text) {
    this.pushMessage('user', text);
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
    const end = Math.max(0, this.messages.length - this.scrollOffset);
    return {
      status: this.status,
      mode: this.mode,
      inputText: this.inputText,
      inputPlaceholder: this.inputPlaceholder,
      scrollOffset: this.scrollOffset,
      followLive: this.followLive,
      scroll_sync: {
        message_end: end,
        duration_ms: this.renderDelayMs,
      },
      rendered: this.rendered,
      messages: this.getVisibleMessages(limit),
      allMessages: this.messages.slice(),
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
    this.scheduleRender();
    return this.rendered;
  }

  scheduleRender() {
    if (!this.output || this.rendered === this.lastRendered) {
      return;
    }
    if (this.renderTimer) {
      return;
    }
    this.renderTimer = setTimeout(() => {
      this.renderTimer = null;
      this.flushRender();
    }, this.renderDelayMs);
    if (typeof this.renderTimer.unref === 'function') {
      this.renderTimer.unref();
    }
  }

  flushRender() {
    if (this.rendered === this.lastRendered) {
      return;
    }
    if (this.output) {
      const frame = `\x1b[2J\x1b[H${this.rendered}\n`;
      this.output.write(frame);
    }
    this.lastRendered = this.rendered;
    this.onChange(this.snapshot());
  }

  scrollUp(lines = 1) {
    this.scrollOffset = Math.min(
      this.getMaxScrollOffset(),
      this.scrollOffset + Math.max(0, Number(lines) || 0),
    );
    this.followLive = this.scrollOffset === 0;
    this.render();
  }

  scrollDown(lines = 1) {
    this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(0, Number(lines) || 0));
    this.followLive = this.scrollOffset === 0;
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
    this.followLive = true;
    this.rendered = '';
    this.lastRendered = '';
    if (this.renderTimer) {
      clearTimeout(this.renderTimer);
      this.renderTimer = null;
    }
  }
}

module.exports = { DeviceUi };
