#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck disable=SC1091
source "$ROOT_DIR/packaging/meta.env"
APP_DIR="$STAGE$APP_INSTALL_DIR"
RUNTIME_DIR="$APP_DIR/runtime"
PI_BUILD_DIR="$ROOT_DIR/dist/pi-build/pi-binaries/linux-arm64"
NODE_BUILD_DIR="$ROOT_DIR/dist/node-runtime/node"
UPDATE_DIR="$RUNTIME_DIR/update"
BIN_DIR="$STAGE$INSTALL_PREFIX/bin"
WRAPPER="$BIN_DIR/$PKG_NAME"
UPDATE_WRAPPER="$BIN_DIR/agentzero-update"

mkdir -p "$RUNTIME_DIR"
mkdir -p "$BIN_DIR"
mkdir -p "$UPDATE_DIR"
cp "$ROOT_DIR/package.json" "$RUNTIME_DIR/"
cp "$ROOT_DIR/package-lock.json" "$RUNTIME_DIR/"
cp -a "$ROOT_DIR/src" "$RUNTIME_DIR/"
cp -a "$ROOT_DIR/public" "$RUNTIME_DIR/"
cp -a "$ROOT_DIR/node_modules" "$RUNTIME_DIR/"
mkdir -p "$RUNTIME_DIR/node"
cp -a "$NODE_BUILD_DIR"/. "$RUNTIME_DIR/node/"
mkdir -p "$RUNTIME_DIR/pi"
cp -a "$PI_BUILD_DIR"/. "$RUNTIME_DIR/pi/"
cp "$ROOT_DIR/packaging/updater/update-manifest.json" "$UPDATE_DIR/update-manifest.json"
cp "$ROOT_DIR/packaging/updater/RELEASE_NOTES.md" "$UPDATE_DIR/RELEASE_NOTES.md"
cp "$ROOT_DIR/packaging/updater/agentzero-update.sh" "$UPDATE_DIR/agentzero-update.sh"
cp "$ROOT_DIR/packaging/updater/pi-update.sh" "$UPDATE_DIR/pi-update.sh"
chmod 0755 "$UPDATE_DIR/agentzero-update.sh" "$UPDATE_DIR/pi-update.sh"
printf '%s\n' "$PKG_VERSION" > "$UPDATE_DIR/current-version.txt"
chmod 0644 "$UPDATE_DIR/current-version.txt"

cat > "$UPDATE_WRAPPER" <<EOF
#!/usr/bin/env sh
set -e
exec /usr/share/APPLaunch/apps/$PKG_NAME/runtime/update/agentzero-update.sh "\$@"
EOF
chmod 0755 "$UPDATE_WRAPPER"

mkdir -p "$APP_DIR/workspace"

cat > "$WRAPPER" <<EOF
#!/usr/bin/env sh
set -e

APP_RUNTIME="/usr/share/APPLaunch/apps/$PKG_NAME/runtime"
WORKSPACE="\${AGENTZERO_WORKSPACE:-\${HOME:-/home/pi}/AgentZero}"
NODE_BIN="\$APP_RUNTIME/node/bin/node"
DATA_HOME="\${XDG_DATA_HOME:-\${HOME:-/home/pi}/.local/share}"
USER_PI_DIR="\${AGENTZERO_PI_DIR:-\$DATA_HOME/agentzero/pi}"
PI_BIN="\$APP_RUNTIME/pi/pi"
PI_PACKAGE_JSON="\$APP_RUNTIME/pi/package.json"
if [ -x "\$USER_PI_DIR/pi" ]; then
  PI_BIN="\$USER_PI_DIR/pi"
  PI_PACKAGE_JSON="\$USER_PI_DIR/package.json"
fi

if [ "\${1:-}" = "token" ]; then
  shift
  cd "\$APP_RUNTIME"
  exec "\$NODE_BIN" src/token-cli.js "\$@"
fi

if [ "\${1:-}" = "pi-update" ]; then
  shift
  exec "\$APP_RUNTIME/update/pi-update.sh" "\$@"
fi

if [ "\${1:-}" = "pi-version" ]; then
  "\$NODE_BIN" -e 'const fs = require("fs"); const pkg = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); console.log(pkg.version || "unknown");' "\$PI_PACKAGE_JSON"
  exit 0
fi

mkdir -p "\$WORKSPACE"
cd "\$APP_RUNTIME"
export AGENTZERO_WORKSPACE="\$WORKSPACE"
export PI_CWD="\$WORKSPACE"
export PI_COMMAND="\$PI_BIN"
exec "\$NODE_BIN" src/server.js "\$@"
EOF

chmod 0755 "$WRAPPER"
