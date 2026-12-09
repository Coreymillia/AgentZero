#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PI_SOURCE_DIR="${PI_SOURCE_DIR:-}"
PI_REPO="${PI_REPO:-https://github.com/earendil-works/pi.git}"
PI_REF="${PI_REF:-main}"
OUT_DIR="${OUT_DIR:-$ROOT/dist/pi-build}"
WORKDIR="$OUT_DIR/pi-src"
BINARY_DIR="$OUT_DIR/pi-binaries"

if [ -z "$PI_SOURCE_DIR" ]; then
  for candidate in "$ROOT/pi-main" "$ROOT/../pi-main"; do
    if [ -d "$candidate" ]; then
      PI_SOURCE_DIR="$candidate"
      break
    fi
  done
fi

rm -rf "$WORKDIR" "$BINARY_DIR"
mkdir -p "$OUT_DIR"

if [ -n "$PI_SOURCE_DIR" ]; then
  echo "-- using local Pi checkout: $PI_SOURCE_DIR"
  mkdir -p "$WORKDIR"
  cp -a "$PI_SOURCE_DIR"/. "$WORKDIR"/
else
  echo "-- cloning Pi: $PI_REPO@$PI_REF"
  git clone --recursive --depth 1 --branch "$PI_REF" "$PI_REPO" "$WORKDIR"
fi

cd "$WORKDIR"
echo "-- building Pi standalone binary bundle"
./scripts/build-binaries.sh --platform linux-arm64 --out "$BINARY_DIR"

echo "Pi build output: $BINARY_DIR/linux-arm64/pi"
rm -rf "$WORKDIR"
