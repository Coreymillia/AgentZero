#!/usr/bin/env bash
set -euo pipefail

PACKAGE="${1:-${PACKAGE:-dist/package-out/agentzero_0.1.0-m5stack1_arm64.deb}}"
DEVICE_HOST="${DEVICE_HOST:-10.160.0.113}"
DEVICE_USER="${DEVICE_USER:-zebay}"
DEVICE_PASS="${DEVICE_PASS:-}"
REMOTE_PACKAGE="${REMOTE_PACKAGE:-/tmp/agentzero.deb}"
REMOTE_WRAPPER="${REMOTE_WRAPPER:-/usr/share/APPLaunch/bin/agentzero}"
REMOTE_LOG="${REMOTE_LOG:-/tmp/agentzero-run.log}"

if [[ ! -f "$PACKAGE" ]]; then
  echo "package not found: $PACKAGE" >&2
  exit 1
fi

if [[ -z "$DEVICE_PASS" ]]; then
  echo "Set DEVICE_PASS (or edit this script to use SSH keys)" >&2
  exit 1
fi

if ! command -v sshpass >/dev/null 2>&1; then
  echo "sshpass is required for password-based deploys" >&2
  exit 1
fi

SCP=(sshpass -p "$DEVICE_PASS" scp -o StrictHostKeyChecking=accept-new)
SSH=(sshpass -p "$DEVICE_PASS" ssh -o StrictHostKeyChecking=accept-new)
TARGET="$DEVICE_USER@$DEVICE_HOST"

printf 'Uploading %s to %s\n' "$PACKAGE" "$TARGET"
"${SCP[@]}" "$PACKAGE" "$TARGET:$REMOTE_PACKAGE"

printf 'Installing package on %s\n' "$TARGET"
"${SSH[@]}" "$TARGET" "printf '%s\n' '$DEVICE_PASS' | sudo -S -p '' dpkg -i '$REMOTE_PACKAGE'"

echo 'Installed. Reboot the device or relaunch AgentZero from the launcher to use the new build.'
