#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$STAGE$APP_INSTALL_DIR"
RUNTIME_DIR="$APP_DIR/runtime"
PI_BUILD_DIR="$ROOT_DIR/dist/pi-build/pi-binaries/linux-arm64"
NODE_BUILD_DIR="$ROOT_DIR/dist/node-runtime/node"
WRAPPER="$STAGE$INSTALL_PREFIX/bin/$PKG_NAME"

mkdir -p "$RUNTIME_DIR"
mkdir -p "$STAGE$INSTALL_PREFIX/bin"
cp "$ROOT_DIR/package.json" "$RUNTIME_DIR/"
cp "$ROOT_DIR/package-lock.json" "$RUNTIME_DIR/"
cp -a "$ROOT_DIR/src" "$RUNTIME_DIR/"
cp -a "$ROOT_DIR/public" "$RUNTIME_DIR/"
cp -a "$ROOT_DIR/node_modules" "$RUNTIME_DIR/"
mkdir -p "$RUNTIME_DIR/node"
cp -a "$NODE_BUILD_DIR"/. "$RUNTIME_DIR/node/"
mkdir -p "$RUNTIME_DIR/pi"
cp -a "$PI_BUILD_DIR"/. "$RUNTIME_DIR/pi/"

mkdir -p "$APP_DIR/workspace"

cat > "$WRAPPER" <<EOF
#!/usr/bin/env sh
set -e

APP_RUNTIME="/usr/share/APPLaunch/apps/$PKG_NAME/runtime"
WORKSPACE="\${AGENTZERO_WORKSPACE:-\${HOME:-/home/pi}/AgentZero}"
NODE_BIN="\$APP_RUNTIME/node/bin/node"
PI_BIN="\$APP_RUNTIME/pi/pi"

mkdir -p "\$WORKSPACE"
cd "\$APP_RUNTIME"
export AGENTZERO_WORKSPACE="\$WORKSPACE"
export PI_CWD="\$WORKSPACE"
export PI_COMMAND="\$PI_BIN"
exec "\$NODE_BIN" src/server.js "\$@"
EOF

chmod 0755 "$WRAPPER"
