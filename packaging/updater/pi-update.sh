#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
RUNTIME_DIR="${AGENTZERO_RUNTIME_DIR:-$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)}"
BUNDLED_PI_DIR="$RUNTIME_DIR/pi"
DATA_HOME="${XDG_DATA_HOME:-${HOME:-/tmp}/.local/share}"
if [ -n "${AGENTZERO_PI_DIR:-}" ]; then
  INSTALL_DIR="$AGENTZERO_PI_DIR"
else
  INSTALL_DIR="$DATA_HOME/agentzero/pi"
fi
RELEASES_LATEST_URL="${PI_RELEASES_LATEST_URL:-https://github.com/earendil-works/pi/releases/latest}"
RELEASE_BASE_URL="${PI_RELEASE_BASE_URL:-https://github.com/earendil-works/pi/releases/download}"

usage() {
  cat <<EOF
usage: agentzero pi-update [--check|--apply|--status]

  --check   Check whether a newer Pi release is available
  --apply   Download, verify, and install the newer Pi release
  --status  Show the active Pi version, install path, and latest version

The updater installs Pi into a user-writable directory:
  $INSTALL_DIR

It does not modify the bundled system files or require root.
EOF
}

die() {
  printf 'error: %s\n' "$*" >&2
  exit 1
}

arch_asset() {
  case "$(uname -m)" in
    aarch64|arm64) printf '%s' 'pi-linux-arm64.tar.gz' ;;
    x86_64|amd64) printf '%s' 'pi-linux-x64.tar.gz' ;;
    *) die "unsupported architecture: $(uname -m)" ;;
  esac
}

read_package_version() {
  package_json="$1"
  [ -f "$package_json" ] || return 1
  python3 - "$package_json" <<'PY'
import json
import sys

with open(sys.argv[1], "r", encoding="utf-8") as handle:
    data = json.load(handle)
version = data.get("version")
if not isinstance(version, str) or not version:
    sys.exit(1)
print(version)
PY
}

active_pi_dir() {
  if [ -x "$INSTALL_DIR/pi" ] && [ -f "$INSTALL_DIR/package.json" ]; then
    printf '%s' "$INSTALL_DIR"
    return 0
  fi
  printf '%s' "$BUNDLED_PI_DIR"
}

read_current_version() {
  current_dir="$(active_pi_dir)"
  read_package_version "$current_dir/package.json" || printf '%s' '0.0.0'
}

resolve_latest_version() {
  final_url="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$RELEASES_LATEST_URL")" ||
    die "could not resolve the latest Pi release"
  tag="${final_url##*/}"
  version="${tag#v}"
  [ -n "$version" ] || die "latest Pi release did not include a version tag"
  case "$version" in
    *[!0-9A-Za-z._-]*) die "unexpected Pi release tag: $tag" ;;
  esac
  printf '%s' "$version"
}

version_is_newer() {
  current="$1"
  latest="$2"

  [ -n "$latest" ] || return 1
  [ "$current" != "$latest" ] || return 1
  newest="$(printf '%s\n%s\n' "$current" "$latest" | sort -V | tail -n 1)"
  [ "$newest" = "$latest" ]
}

check_update() {
  current="$(read_current_version)"
  latest="$(resolve_latest_version)"

  if ! version_is_newer "$current" "$latest"; then
    printf 'Pi is already up to date (%s).\n' "$current"
    printf 'Active runtime: %s\n' "$(active_pi_dir)"
    exit 0
  fi

  printf 'Pi update available: %s -> %s\n' "$current" "$latest"
  printf 'Active runtime: %s\n' "$(active_pi_dir)"
  printf 'Install target: %s\n' "$INSTALL_DIR"
  printf 'Run "agentzero pi-update --apply" to install it.\n'
}

apply_update() {
  current="$(read_current_version)"
  latest="$(resolve_latest_version)"

  if ! version_is_newer "$current" "$latest"; then
    printf 'Pi is already up to date (%s).\n' "$current"
    exit 0
  fi

  asset="$(arch_asset)"
  base_url="$RELEASE_BASE_URL/v$latest"
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/agentzero-pi-update.XXXXXX")"
  cleanup() {
    rm -rf "$tmp_dir"
  }
  trap cleanup EXIT INT TERM

  archive="$tmp_dir/$asset"
  sums="$tmp_dir/SHA256SUMS"
  extract_dir="$tmp_dir/extract"

  printf 'Downloading Pi %s (%s)...\n' "$latest" "$asset"
  curl -fsSL -o "$sums" "$base_url/SHA256SUMS" ||
    die "could not download Pi SHA256SUMS"
  curl -fsSL -o "$archive" "$base_url/$asset" ||
    die "could not download $asset"

  expected="$(awk -v name="$asset" '$2 == name { print $1; exit }' "$sums")"
  [ -n "$expected" ] || die "SHA256SUMS does not list $asset"
  actual="$(sha256sum "$archive" | awk '{ print $1 }')"
  if [ "$expected" != "$actual" ]; then
    die "checksum mismatch for $asset (expected $expected, got $actual)"
  fi
  printf 'Checksum verified.\n'

  mkdir -p "$extract_dir"
  tar -xzf "$archive" -C "$extract_dir"
  new_pi_dir="$extract_dir/pi"
  [ -f "$new_pi_dir/package.json" ] || die "archive did not contain pi/package.json"
  [ -x "$new_pi_dir/pi" ] || die "archive did not contain an executable pi binary"

  extracted_version="$(read_package_version "$new_pi_dir/package.json")" ||
    die "could not read version from downloaded Pi package"
  if [ "$extracted_version" != "$latest" ]; then
    die "downloaded Pi version $extracted_version does not match $latest"
  fi

  install_parent="$(dirname "$INSTALL_DIR")"
  mkdir -p "$install_parent"
  staging="$INSTALL_DIR.new.$$"
  backup="$INSTALL_DIR.prev"
  rm -rf "$staging" "$backup"
  cp -a "$new_pi_dir" "$staging"

  if [ -e "$INSTALL_DIR" ]; then
    mv "$INSTALL_DIR" "$backup"
  fi
  if ! mv "$staging" "$INSTALL_DIR"; then
    if [ -e "$backup" ] && [ ! -e "$INSTALL_DIR" ]; then
      mv "$backup" "$INSTALL_DIR" || true
    fi
    die "could not install Pi into $INSTALL_DIR"
  fi
  rm -rf "$backup"

  printf 'Installed Pi %s to %s.\n' "$latest" "$INSTALL_DIR"
  printf 'Restart AgentZero to use the updated Pi runtime.\n'
}

status_update() {
  current="$(read_current_version)"
  latest="$(resolve_latest_version)"
  printf 'current=%s\n' "$current"
  printf 'latest=%s\n' "$latest"
  printf 'active_dir=%s\n' "$(active_pi_dir)"
  printf 'install_dir=%s\n' "$INSTALL_DIR"
  printf 'asset=%s\n' "$(arch_asset)"
}

case "${1:---check}" in
  --check|check)
    check_update
    ;;
  --apply|apply)
    apply_update
    ;;
  --status|status)
    status_update
    ;;
  -h|--help|help)
    usage
    ;;
  *)
    usage
    exit 1
    ;;
esac
