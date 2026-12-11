#!/usr/bin/env sh
set -eu

APP_NAME="agentzero"
APP_RUNTIME="/usr/share/APPLaunch/apps/agentzero/runtime"
UPDATE_DIR="$APP_RUNTIME/update"
LOCAL_MANIFEST="$UPDATE_DIR/update-manifest.json"
CURRENT_FILE="$UPDATE_DIR/current-version.txt"
NOTES_FILE="$UPDATE_DIR/RELEASE_NOTES.md"
TMP_DIR="/tmp/agentzero-update"
MANIFEST_URL="${AGENTZERO_UPDATE_MANIFEST_URL:-https://raw.githubusercontent.com/Coreymillia/AgentZero/main/packaging/updater/update-manifest.json}"

mkdir -p "$TMP_DIR"

usage() {
  cat <<EOF
usage: agentzero-update [--check|--apply|--status]

  --check   Check whether a newer AgentZero release is available
  --apply   Download, verify, and install the newer release if available
  --status   Show the installed version and the manifest version
EOF
}

read_current_version() {
  if [ -f "$CURRENT_FILE" ]; then
    cat "$CURRENT_FILE"
  else
    echo "0.0.0"
  fi
}

load_manifest() {
  manifest_path="$TMP_DIR/manifest.json"
  rm -f "$manifest_path"

  if [ -n "$MANIFEST_URL" ] && command -v curl >/dev/null 2>&1; then
    if curl -fsSL "$MANIFEST_URL" -o "$manifest_path"; then
      printf '%s\n' "$manifest_path"
      return 0
    fi
  fi

  if [ -f "$LOCAL_MANIFEST" ]; then
    cp "$LOCAL_MANIFEST" "$manifest_path"
    printf '%s\n' "$manifest_path"
    return 0
  fi

  printf 'error: could not load an AgentZero update manifest\n' >&2
  return 1
}

manifest_field() {
  field="$1"
  manifest_path="$2"
  python3 - "$manifest_path" "$field" <<'PY'
import json
import sys

path = sys.argv[1]
field = sys.argv[2]

with open(path, "r", encoding="utf-8") as f:
    data = json.load(f)

value = data.get(field, "")
if not isinstance(value, str):
    value = ""
print(value)
PY
}

version_is_newer() {
  current="$1"
  latest="$2"

  [ -n "$latest" ] || return 1
  [ "$current" != "$latest" ] || return 1

  newest=$(printf '%s\n%s\n' "$current" "$latest" | sort -V | tail -n 1)
  [ "$newest" = "$latest" ]
}

show_release_notes() {
  if [ -f "$NOTES_FILE" ]; then
    printf '\nRelease notes:\n'
    sed -n '1,80p' "$NOTES_FILE"
    printf '\n'
  fi
}

check_update() {
  current="$(read_current_version)"
  manifest_path="$(load_manifest)"
  latest="$(manifest_field version "$manifest_path")"

  if ! version_is_newer "$current" "$latest"; then
    printf 'AgentZero is already up to date (%s).\n' "$current"
    exit 0
  fi

  url="$(manifest_field url "$manifest_path")"
  sha256="$(manifest_field sha256 "$manifest_path")"

  printf 'Update available: %s -> %s\n' "$current" "$latest"
  if [ -n "$url" ]; then
    printf 'Download: %s\n' "$url"
  fi
  if [ -n "$sha256" ]; then
    printf 'SHA256:   %s\n' "$sha256"
  fi
  show_release_notes
}

install_package() {
  deb_path="$1"

  if [ "$(id -u)" -eq 0 ]; then
    dpkg -i "$deb_path"
    return
  fi

  if command -v sudo >/dev/null 2>&1; then
    sudo dpkg -i "$deb_path"
    return
  fi

  dpkg -i "$deb_path"
}

apply_update() {
  current="$(read_current_version)"
  manifest_path="$(load_manifest)"
  latest="$(manifest_field version "$manifest_path")"

  if ! version_is_newer "$current" "$latest"; then
    printf 'AgentZero is already up to date (%s).\n' "$current"
    exit 0
  fi

  url="$(manifest_field url "$manifest_path")"
  sha256="$(manifest_field sha256 "$manifest_path")"
  if [ -z "$url" ] || [ -z "$sha256" ]; then
    printf 'error: the update manifest is incomplete; missing url or sha256 for %s\n' "$latest" >&2
    exit 1
  fi

  deb_path="$TMP_DIR/agentzero_${latest}.deb"

  printf 'Downloading AgentZero %s...\n' "$latest"
  curl -fsSL -o "$deb_path" "$url"

  printf 'Verifying checksum...\n'
  printf '%s  %s\n' "$sha256" "$deb_path" | sha256sum -c -

  printf 'Installing update...\n'
  install_package "$deb_path"

  printf 'Update installed. Please restart AgentZero to use version %s.\n' "$latest"
}

status_update() {
  current="$(read_current_version)"
  manifest_path="$(load_manifest)"
  latest="$(manifest_field version "$manifest_path")"

  printf 'current=%s\n' "$current"
  printf 'latest=%s\n' "$latest"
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
