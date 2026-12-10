# AgentZero

AgentZero is a simple WebUI wrapper around the Pi coding agent.

## What it does

- starts Pi in a device-first input/live session
- keeps Pi itself unchanged
- includes an optional browser mirror for advanced use

## Status

This repo is now the standalone home for the app. The browser UI is local and
self-hosted, and the packaging scaffold is in place for CardputerZero.
Pi and a local Node runtime are bundled into the app build. The device UI
opens first on a small input screen, then switches to a live output screen once
you submit. The browser mirror is optional and shares the same live session.

## Run locally

```bash
npm install
npm start
```

Then open the device UI at:

```text
http://localhost:3000/
```

Optional browser mirror:

```text
http://localhost:3000/mirror
```

## Environment variables

- `PORT` — HTTP port, default `3000`
- `AGENTZERO_WORKSPACE` — workspace directory / launch root for the app, default `./workspace`
- `PI_COMMAND` — command used to launch Pi, default `pi`
- `PI_ARGS` — extra arguments for Pi, split on spaces
- `PI_CWD` — working directory for Pi, default workspace directory

## Vendor browser assets

The WebUI uses local copies of xterm.js and the fit addon. Regenerate them with:

```bash
npm run vendor:webui
```

## Build Pi for bundling

```bash
export PI_SOURCE_DIR=/path/to/pi-main
npm run build:pi
```

If `PI_SOURCE_DIR` is not set, the build script prefers a nearby `pi-main/`
checkout when present, otherwise it clones the upstream Pi repo.
The CardputerZero package build runs this automatically.

## CardputerZero packaging

The repo includes AppBuilder metadata and packaging scaffolding under
`app-builder.json` and `packaging/`.
Run `packaging/build.sh` to build the bundled Pi runtime and `packaging/stage.sh`
to assemble the AppLaunch filesystem layout.
