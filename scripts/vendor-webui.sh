#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="$ROOT/public/vendor"

mkdir -p "$DEST"
cp "$ROOT/node_modules/xterm/css/xterm.css" "$DEST/xterm.css"
cp "$ROOT/node_modules/xterm/lib/xterm.js" "$DEST/xterm.js"
cp "$ROOT/node_modules/xterm-addon-fit/lib/xterm-addon-fit.js" "$DEST/xterm-addon-fit.js"

echo "Vendored xterm assets into $DEST"
