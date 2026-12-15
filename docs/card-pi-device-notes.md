# Card Pi vs. AgentZero — Device Examination Notes

Examined the device at `10.160.0.113` (`CardputerZero`, user `zebay`) on 2026-12-15.
Sources inspected on-device: Card Pi 0.0.7 (`/usr/lib/card-pi/card_pi/`), installed AgentZero 0.1.1
(`/usr/share/APPLaunch/apps/agentzero/runtime`), and the last AgentZero Pi session
(`~/.pi/agent/sessions/--home-zebay-AgentZero--/2026-12-14T18-00-16-849Z_*.jsonl`).
Local `src/server.js` matches the installed runtime (23,328 bytes).

## 1. Device / package layout

### Card Pi
- Desktop entry: `Terminal=false` → owns the framebuffer directly.
- Launcher: `/usr/bin/card-pi` → exports `PYTHONPATH=/usr/lib/card-pi`, runs `python3 -m card_pi`.
- App code: `/usr/lib/card-pi/card_pi/` — 10 Python files, ~184 KB total:
  - `app.py` (104 KB, ~2,280 lines): state machine, pages, input, rendering
  - `device_screen.py`: framebuffer + evdev key decoding
  - `pi.py`: Pi discovery, settings, sessions, JSON-RPC transport
  - `native.py`: embedded PTY + pyte terminal for Pi's native interactive mode
  - `markdown.py`: Markdown layout for framebuffer
  - `ime.py`: Rime pinyin IME wrapper
  - `i18n.py`: zh/en strings
  - `native-session.mjs`: Pi extension reporting active session back to Card Pi
- Docs: `/usr/share/doc/card-pi/` (MIT, © 2026 Moeyuuko).
- Config: `~/.config/card-pi/settings.json` (not created yet on this device; code defaults apply).
- Runtime deps: PIL, pyte, markdown-it, librime + Rime data, Noto CJK / DejaVu Mono fonts.
- No network listener.

### AgentZero (as installed)
- Desktop entry: `Terminal=true` → APPLaunch gives it a terminal, so the device sees raw PTY ANSI.
- Launcher: `/usr/share/APPLaunch/bin/agentzero` → runs bundled Node on
  `/usr/share/APPLaunch/apps/agentzero/runtime/src/server.js` with `PI_CWD=~/AgentZero`.
- Runtime bundle: `src/{server.js,device-ui.js}`, `public/` (xterm.js UI), bundled `node/`, bundled `pi/`,
  `node_modules/`, `update/` scaffold.
- Workspace/state: `~/AgentZero/.agentzero/device-state.json` (mode 664 currently).
- Services a browser UI + REST/WS on port 3000; no framebuffer code on device.

## 2. On-device screen layout (the main difference)

### Card Pi — pixel-owned 320×170 layout
Card Pi draws with PIL to `/dev/fb*` and treats the screen as a real 320×170 layout:

- **Geometry**: `WIDTH=320`, `HEIGHT=170`; palette: BG `#10151c`, PANEL `#1c2936`,
  TEXT `#edf2f7`, DIM `#a3b4c5`, ACCENT `#85e6b9`.
- **Persistent chrome**
  - **Header: y=0–24 (24 px)**
    - Left: page title at x=7, y=12, 13 px Noto CJK font.
    - Right: ticker (8 s period, slide animation) showing `Card Pi 0.0.7` then
      `MM-DD HH:MM  Battery N%`; compact mode shows only time + battery.
    - On list pages with >6 rows: header shows `selected/total` instead.
  - **Footer: y=149–170 (21 px)**
    - Small 12 px hint line at x=7, y=159, changed per page
      (e.g. `↑↓ 选择   OK 确认   Esc 返回`).
    - Some pages draw extra shortcut labels inside the footer bar.
  - **Body: y=24–149 (125 px)**
- **List page layout** (home, workspace, sessions, settings, menus, etc.):
  - Start at y=28.
  - Home: row height 17 px, 7 visible rows, optional numeric shortcuts `1  label` (1–7).
  - Other lists: row height 19 px, 6 visible rows.
  - Selected row: filled PANEL rectangle from x=4 to x=314.
  - Text width ~301 px, clipped with ellipsis; path pages can clip from the tail.
  - Right-side scrollbar at x=316–318 when list > visible rows.
  - Session lists show relative timestamp right-aligned at x=309 (`HH:MM`, `MM-DD`, `昨天`).
  - Empty list falls back to a notice line at y=40.
- **Chat page layout**:
  - Transcript starts y=26, row height = chat font size (11/13/15) + 3 px compact or +6 px relaxed.
  - Transcript visible rows computed to fit above prompt panel; Markdown styled rows with
    code-block background bands and user-message `> ` prefix.
  - Bottom prompt panel: filled PANEL from `prompt_y-14` to bottom.
    - Baseline at `prompt_y+7`; prompt panel top is ~y=145 single-line, ~y=132 when IME preedit shown,
      moves up 16 px per extra input row (max 1–3 rows configurable).
    - Input mode badge (`EN`, `简`, `繁`, `双简`…) at x=6.
    - Multiline draft starts x=33, 16 px line spacing, cursor drawn as vertical caret.
  - Status/shortcut strip at y=155 (15 px high), split into two tickers:
    - Left: model, thinking level, token/cache/context usage, notices, or
      `tool name · elapsed s` while busy.
    - Right: shortcuts (`Fn+L 聊天记录`, `Tab 菜单`, `Ctrl+空格 中英`, `↑↓ 回找输入`, `/ Pi 命令`)
      or `Esc 停止` while busy.
  - IME candidate bar at y=142 with preedit text and numbered candidates.
- **Text-input pages**:
  - Notice line at y=40; input box rectangle (6,65)–(313,92) in PANEL.
  - Mode badge at x=10, y=78; field text from x=36, width ~272 px.
  - Candidate row at y=101 when composing.
- **Detail / history view**:
  - History: custom header at y=8 (`OK 命令详情` / `Esc 返回`), transcript from y=16 full height;
    selecting a tool row and pressing OK opens detail.
  - Detail: 7 lines at y=29 + 16 px each, scrolling with offset.
- **Native Pi terminal page**:
  - Full-screen pyte screen inside 320×170, no normal header.
  - Terminal metrics configurable 8/9/11 px mono font, cell height = size+3, cell width =
    ceil(mono `M` advance); grid = `(WIDTH-10)//cell_width` × `149//cell_height`
    (roughly 40–50 cols × 10–13 rows).
  - Renders 16 named ANSI colors mapped to palette; cursor underline; footer label
    `Pi 原生命令   Ctrl+Q 返回 Card Pi`.
  - Native session file reported back via `native-session.mjs` so the structured chat can resume
    the same session.
- **Overlays / feedback**:
  - Toast bar replaces footer area (y=150–170), centered message, 1.5 s (3 s on error).
  - Confirm dialogs are just list pages; dangerous purge action colored `#ff8888`.
  - Long-press Esc quits from home; key-repeat acceleration for navigation/backspace/arrow keys.

### AgentZero — current device presentation
- Because the desktop entry uses `Terminal=true`, the device displays the APPLaunch terminal running
  the raw Pi TUI. There is no AgentZero-owned device layout in the live path.
- `DeviceUi` (`src/device-ui.js`) defines a plain-text frame:
  - `AgentZero`, `STATUS`, `MODE`, `INPUT`, blank line, then the last ≤12 messages prefixed
    `> ` / `< `.
  - Rendered as full-screen ANSI clear + home (`\x1b[2J\x1b[H`) every 16 ms.
- `DeviceUi` is never mounted; `/api/device-ui` has no consumer. Mounting it on stdout alongside
  Pi's PTY output would corrupt both streams.
- PTY geometry: the server originally forced Pi to `34×32`, but the actual APPLaunch terminal TTY
  on the device is `45×10` (`stty -F /dev/pts/0 size`). That mismatch clipped Pi's fullscreen screen
  to the top 10 rows and made backscrolling lose content. The server now detects the terminal size
  from stdout TTY (falling back to 45×10) and spawns Pi at that size; browser resize messages were
  removed so the shared PTY stays at the device geometry.
- Device-only keys currently intercepted in `handleDeviceInput`: `Ctrl+B` toggles browser helper,
  `Ctrl+U` runs AgentZero update check. Everything else goes to Pi.

## 3. Takeaways for AgentZero's device layout

1. **Own the screen instead of sharing a raw PTY.** A polished device layout needs a dedicated
   renderer (PIL framebuffer as Card Pi does, or an ANSI TUI constrained to the device grid).
   Do not layer `DeviceUi` frames over Pi's interactive PTY output.
2. **Adopt the three-zone chrome**: 24 px header (title + status ticker/clock/battery or list
   position), flexible body, 21 px footer with page-specific key hints. It makes every screen
   self-explanatory and consistent.
3. **Reuse one list component everywhere**: 6–7 rows, highlighted selection, scrollbar,
   position counter in header, numeric shortcuts on home, ellipsis clipping, right-aligned metadata.
4. **Make navigation a page stack with clear back behavior.** Card Pi uses home → workspace/browse →
   sessions → chat, chat menu/slash menu → settings, with Esc/back handled per page. AgentZero
   currently has no device navigation at all.
5. **Use Pi RPC mode (`pi --mode rpc`) for the structured device/browser UI**, and keep a separate
   native terminal page (pyte-like or PTY passthrough) for Pi's own interactive commands, with a
   dedicated return key (`Ctrl+Q`) and the `native-session.mjs` trick to keep the same session.
   This is the key architectural dependency for matching Card Pi's chat layout.
6. **Port the chat page conventions**: bottom-growing prompt (1–3 rows), input history recall,
   right/left status tickers (model/thinking/usage/elapsed tool timer vs. shortcuts), Markdown
   styling, tool rows with Enter-for-detail, and streaming/typewriter polish.
7. **Borrow small UX details**: battery + clock in header, toast feedback, scroll indicators,
   long-press Esc to quit, key-repeat acceleration, and 8/9/11 px terminal sizing.
8. **Keep device rendering dirty-flag based** so redraws happen only on state changes.
9. **Decide the browser/device split deliberately.** If the browser keeps driving the shared PTY,
   a structured device UI can't coexist cleanly. Either:
   - device = structured RPC UI + optional native terminal; browser = xterm mirror of the native
     session or structured chat, or
   - keep the current shared-PTY model and accept that the device remains raw Pi.
10. **Filesystem/package notes**: Card Pi's split (tiny `/usr/bin` launcher + `/usr/lib` package +
    `~/.config/card-pi/settings.json`) is cleaner than bundling Node/Pi/public/src all under
    `/usr/share/APPLaunch/apps/agentzero/runtime`. AgentZero needs its runtime bundle, but device
    state/config should live in a proper config/state dir with `0600` permissions and atomic writes
    rather than in the workspace.

## 4. Other comparison points (from on-device source)

- Card Pi has session/project management: recent projects, workspace browser, session titles,
  rename, trash/restore/purge, resume, per-session drafts, custom session dirs.
- Card Pi has full zh/en i18n and an offline Rime pinyin IME; AgentZero is English-only with raw
  keystrokes.
- Card Pi validates Pi version before spawning and supports Pi install/update; AgentZero assumes the
  bundled Pi and has its own package updater.
- AgentZero's differentiators remain the browser terminal mirror, file transfer REST API, and
  guided auth flow; Card Pi has no network listener and is strictly local.
- Known AgentZero issues already surfaced in the prior session: unauthenticated `*:3000` server,
  no WS Origin check, dead login/file/DeviceUi code, plaintext `loginSecret` in mode-664 state file,
  symlink path escape via upload/download, and unused `blessed` dependency.
  (Partial cleanup applied: `loginSecret` persistence removed; `device-state.json` is now written
  atomically with mode `0600` and its directory with mode `0700`. Remaining items are still open.)

## 5. Browser UI status

Browser scrolling is fixed in source: mouse-wheel events over the terminal are translated to
Pi's PageUp/PageDown keys while the fullscreen alternate screen is active, and the browser
terminal is locked to the device TTY geometry so browser resizing can no longer change the
device viewport.

Diagnostic on the device with a 120-line numbered response: Pi's session JSONL contained all 120
lines. The device TTY is 45×10, so the earlier 34×32 PTY was clipping most rows; the server now
detects 45×10 from stdout and the transcript viewer renders to the actual terminal height.
A hybrid full-text transcript viewer was added on the device: `Ctrl+Q` opens a full-text ANSI pager
rendering Pi's session JSONL (user, assistant, thinking, tool calls, tool results), with
`Up`/`Down` line scrolling, `PgUp`/`PgDn` half-page scrolling, `Home`/`End` jumps, and
`Ctrl+Q`/`Esc` returning to the live Pi screen. The Pi extension `src/session-report.mjs` reports
the active session file; a newest-session-file fallback is used if no report exists.

The browser now also has a side-by-side full-text transcript pane backed by
`/api/transcript` (session JSONL -> structured blocks), with native browser
scrolling, selection/copy, live refresh, and independent Follow/Pause. The live
terminal stays locked to the device geometry so the device is unaffected.

Stage 2 added the browser Files panel: `/api/files` browse/navigation,
`/api/upload` (picker or drag-and-drop), and `/api/download`. The file APIs now
resolve real paths inside the workspace, reject symlink escapes, block the
internal `.agentzero` directory, and validate upload targets/filenames.

Browser auth is now implemented: `src/auth-token.js` stores a persistent random
token in `~/.config/agentzero/browser-token` (`0600`, directory `0700`); the
browser signs in once with the token and keeps a 30-day HMAC-derived HttpOnly
`SameSite=Strict` cookie. HTTP routes/APIs and `/ws/terminal` require auth and a
matching Origin; disabling the browser helper gates APIs/WS and closes clients.
`Ctrl+B` on the device shows a token/URL overlay, and `agentzero token` /
`agentzero token --rotate` retrieve or rotate the token live (the server watches
the token file and invalidates old cookies/sockets).
