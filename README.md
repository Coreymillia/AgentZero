# AgentZero

AgentZero is a simple WebUI wrapper around the Pi coding agent.

## What it does

- starts Pi on the CardputerZero terminal and mirrors the same live session in the browser
- lets you upload files to the device and download files back
- shows transcript, file browsing, and QR/share tools in the browser UI
- bundles Pi 1.10.0 and includes an updater for newer Pi releases
- keeps Pi itself unchanged

## Status

This repo is now the standalone home for the app. The browser UI is local and
self-hosted, and the packaging scaffold is in place for CardputerZero.
Pi and a local Node runtime are bundled into the app build, and the terminal
launch plus browser mirror share the same live session. The current build keeps
the browser helper enabled, while the device screen stays intentionally narrow
so text wraps instead of running off the CardputerZero display. The browser
mirror has a small Follow Live / Scroll Back toggle so you can review history
without typing into Pi; typing or new output snaps the view back to the live
prompt.

AgentZero is device-first: use the CardputerZero UI for day-to-day work, and use
the browser as a live mirror when you want a second view. The current package
version is `0.1.4`, and the bundled Pi runtime is `1.10.0`. On startup AgentZero
ensures Pi's `~/.pi/agent/settings.json` defaults include `quietStartup: "header"`
and `collapseChangelog: true`, so Pi upgrades show a condensed one-line update
notice instead of filling the small device screen with the full What's New
changelog. The app icon is the Pi logo from `packaging/icon.png`.

The browser terminal is locked to the device terminal's actual geometry (detected from the device TTY, e.g.
45×10 under CardputerZero APPLaunch); mouse-wheel scrolling over the browser
terminal scrolls Pi's fullscreen transcript by sending PageUp/PageDown to the
shared session. Alongside the terminal, the browser shows a full-text transcript
pane backed by the active Pi session JSONL, with native scrolling, text selection,
copy/paste, live refresh, and an independent Follow/Pause control. A Files panel
browses workspace folders, downloads files, and uploads files via picker or
drag-and-drop; file APIs stay confined to the workspace and hide the internal
`.agentzero` directory.

The browser UI requires a persistent token stored outside the workspace at
`~/.config/agentzero/browser-token` (mode `0600`). The first browser connection
asks for the token and then keeps an `HttpOnly` session cookie for 30 days. On
the device shell, run `agentzero token` to retrieve the token and browser URLs,
or `agentzero token --rotate` to invalidate old sessions immediately.

Pi may take a short warm-up after launch before the prompt and model list are
fully ready. Because providers vary a lot, there is no single model recommendation
that fits every setup; some flagship models may be too heavy for the board or may
not be available through a given provider, so it is worth testing a few options.

## CardputerZero controls

- `Fn + PgUp` / `Fn + PgDn` scroll the terminal output history on the device.
- `Fn + Arrow keys` move through Pi's interactive selection lists and `/`
  command menus.
- `Ctrl + B` toggles the browser helper on or off on the device. When enabling
  it, the device shows the browser URL and auth token overlay; press any key to
  return to Pi. The state is stored in `.agentzero/device-state.json`.
- `Ctrl + Q` opens the full-text transcript viewer for the active Pi session.
  `Up`/`Down` scroll one line, `PgUp`/`PgDn` scroll a half page, and `Home`/`End`
  jump to the top/bottom. Press `Ctrl + Q` or `Esc` to return to the live Pi screen.
- `Ctrl + R` shows the share overlay with the WebUI URL, browser token, and the
  AgentZero GitHub repository URL. Press any key to return to Pi. QR codes for the
  WebUI and GitHub repository are available in the browser UI via the **QR / Share**
  button or `Alt + Shift + Q` in the browser; the device terminal is only 45×10
  cells, which is too small for a scannable QR code.
  Note: APPLaunch does not forward the `Fn` modifier to terminal apps, so `Fn + Q`
  cannot be detected inside AgentZero; `Ctrl + R` is the device hotkey instead.
- `Ctrl + U` checks for AgentZero updates with the bundled updater command.
- `agentzero pi-update --check` / `agentzero pi-update --apply` checks for or
  installs the latest upstream Pi release (see **Updating Pi** below).
- Provider and model selection are handled by Pi itself; use `/login` first, then
  `/model` to choose the model you want to work with. In the model picker, press
  `Ctrl + S` to save the selected model as the default for future launches.

## Getting started

1. Launch AgentZero on the CardputerZero.
2. First, use `/login` to authenticate one of the available providers.
3. Use `/model` to pick the model you want. Press `Ctrl + S` in the model picker
   if you want to save it as the default for future launches.
4. Start working in the terminal; the browser mirror will follow along.

```bash
npm install
npm start
```

Then open:

```text
http://localhost:3000
```

If the session feels slow right after launch, give Pi a moment to warm up.

## Browser authentication

The browser UI is protected by a persistent token stored outside the workspace:

```text
~/.config/agentzero/browser-token
```

The token file is created automatically with mode `0600` inside a `0700`
directory. It is separate from Pi's provider credentials in
`~/.pi/agent/auth.json`.

### First-time browser sign in

1. On the CardputerZero, press `Ctrl + B` to enable the browser helper.
   The device shows a temporary overlay with the browser URL and token.
2. Press any key to return to Pi.
3. On your PC, open the displayed URL, for example:
   `http://10.160.0.113:3000/`
4. Enter the token from the device overlay on the AgentZero sign-in page and
   choose **Sign in**.
5. The browser stores a 30-day `HttpOnly; SameSite=Strict` session cookie.
   Reloading the page or restarting AgentZero does **not** require entering the
   token again.

You can also retrieve the token from a device shell:

```bash
agentzero token
```

This prints the current token, token-file path, and browser URLs.

### Rotating the token

To invalidate all existing browser sessions and generate a new token:

```bash
agentzero token --rotate
```

Rotation takes effect immediately without restarting AgentZero. Existing cookies
stop working and active browser terminal WebSocket connections are closed.

### Disabling browser access

Press `Ctrl + B` on the device to disable the browser helper. While disabled, the
API and WebSocket endpoints are blocked and existing browser terminal
connections are closed. Pressing `Ctrl + B` again enables it and shows the
token/URL overlay.

For local development, run `node src/token-cli.js` (or
`node src/token-cli.js --rotate`) instead of the installed `agentzero` wrapper.

## Environment variables

- `PORT` — HTTP port, default `3000`
- `AGENTZERO_WORKSPACE` — workspace directory exposed to file upload/download, default `./workspace`
- `PI_COMMAND` — command used to launch Pi, default `pi`
- `PI_ARGS` — extra arguments for Pi, split on spaces
- `PI_CWD` — working directory for Pi, default workspace directory
- `AGENTZERO_TOKEN` — optional browser token override; when set, the token file is not used
- `AGENTZERO_TOKEN_PATH` — optional alternate path for the browser token file
- `AGENTZERO_TERMINAL_COLS` / `AGENTZERO_TERMINAL_ROWS` — optional terminal geometry overrides
- `AGENTZERO_PI_DIR` — optional override for the user-installed Pi runtime directory used by the wrapper and Pi updater

## App icon

The AgentZero app icon is `packaging/icon.png` (256×256 RGBA), rendered from `packaging/icon.svg` (the Pi
logo SVG). It is staged to
`/usr/share/APPLaunch/share/images/agentzero.png` on the device. APPLaunch caches
launcher icons at startup, so restart APPLaunch (or reboot) after replacing the
icon to see it in the launcher.

## Screenshots

![CardputerZero UI](Images/IMG_20261210_092145314_HDR.jpg)

![Browser mirror on PC](Images/IMG_20261210_092428495_HDR.jpg)

![Model selection and login flow](Images/IMG_20261210_093441397_HDR.jpg)

![CardputerZero Pi startup screen](Images/IMG_20261215_112655519_HDR.jpg)

![Browser workspace with terminal, transcript, and files](Images/IMG_20261215_113506521_HDR.jpg)

## QR codes in the browser UI

The browser UI has a **QR / Share** button (also `Alt + Shift + Q`). It displays:

- a QR code for the current WebUI URL (`http://<device-ip>:3000/`)
- a QR code for the AgentZero GitHub repository
  (`https://github.com/Coreymillia/AgentZero`)

The browser token is intentionally **not** embedded in the WebUI QR URL. Tokens in
query strings leak into browser history and referrers; the token is already shown
on the device with `Ctrl + B` / `Ctrl + R` or with `agentzero token`.

## Updating Pi

AgentZero bundles Pi and can also update Pi independently of the Debian package.
The updater resolves the latest release from
`https://github.com/earendil-works/pi/releases`, downloads the matching
`pi-linux-<arch>.tar.gz` asset, verifies it against the release `SHA256SUMS`, and
installs it into a user-writable directory:

```text
~/.local/share/agentzero/pi
```

The `agentzero` wrapper prefers that directory over the bundled
`runtime/pi` when present, so no root access is needed and a future AgentZero
package update cannot overwrite the updated Pi runtime.

```bash
agentzero pi-version
agentzero pi-update --check
agentzero pi-update --apply
agentzero pi-update --status
```

After `--apply`, restart AgentZero to launch the updated Pi binary. Set
`AGENTZERO_PI_DIR` to override the install directory, or run
`agentzero-update --check` to check for an AgentZero package update.

## Vendor browser assets

The WebUI uses local copies of xterm.js, the fit addon, and qrcode-generator.
Regenerate the xterm copies with:

```bash
npm run vendor:webui
```

The QR code generator is vendored at `public/vendor/qrcode.js`
(QR Code Generator for JavaScript, MIT, © 2009 Kazuhiko Arase).

## Build Pi for bundling

```bash
export PI_SOURCE_DIR=/path/to/pi-main
npm run build:pi
```

If `PI_SOURCE_DIR` is not set, the build script prefers a nearby `pi-main/`
checkout when present, otherwise it clones the upstream Pi repo.
The CardputerZero package build runs this automatically. The local `pi-main/`
checkout and `dist/pi-build` runtime are currently pinned to Pi 1.10.0.

## CardputerZero packaging

The repo includes AppBuilder metadata and packaging scaffolding under
`app-builder.json` and `packaging/`.
Run `packaging/build.sh` to build the bundled Pi runtime and `packaging/stage.sh`
to assemble the AppLaunch filesystem layout.
The package version lives in `package.json`, `package-lock.json`,
`packaging/meta.env`, and `app-builder.json`; keep them in sync when releasing.
The staging script installs the Pi logo icon, both update scripts
(`agentzero-update` for the package and `pi-update` for Pi), and the wrapper with
`token`, `pi-update`, and `pi-version` subcommands.
