#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_VERSION="${NODE_VERSION:-v22.22.3}"
OUT_DIR="${OUT_DIR:-$ROOT/dist/node-runtime}"

case "$(uname -m)" in
  aarch64|arm64) NODE_ARCH="arm64" ;;
  x86_64|amd64) NODE_ARCH="x64" ;;
  *) echo "unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

TARBALL="node-${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"
URL="https://nodejs.org/dist/${NODE_VERSION}/${TARBALL}"
TMPDIR="$(mktemp -d)"
trap 'rm -rf "$TMPDIR"' EXIT

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

echo "-- downloading Node.js ${NODE_VERSION} (${NODE_ARCH})"
curl -fsSLo "$TMPDIR/$TARBALL" "$URL"

echo "-- extracting Node.js runtime"
tar -xJf "$TMPDIR/$TARBALL" -C "$OUT_DIR"
extracted_dir="$(find "$OUT_DIR" -mindepth 1 -maxdepth 1 -type d -name "node-*" | head -1)"
if [ -z "$extracted_dir" ]; then
  echo "failed to locate extracted Node directory" >&2
  exit 1
fi
rm -rf "$OUT_DIR/node"
mv "$extracted_dir" "$OUT_DIR/node"

"$OUT_DIR/node/bin/node" -v
