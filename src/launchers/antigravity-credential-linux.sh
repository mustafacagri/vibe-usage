#!/bin/bash
# Internal transport only. Never logs, prints or exposes credential bytes.
# Antigravity on Linux keeps its one active sign-in in the Secret Service (libsecret) item with
# service=gemini, username=antigravity, holding the same JSON an isolated profile keeps in its
# antigravity-oauth-token file. The bytes go from file or item to item through pipes only.
set -uo pipefail

ACTION="${1:-}"
TOKEN_FILE="${2:-}"
TOOL="secret-tool"

emit() {
  printf '%s\n' "$1"
}

lookup() {
  "$TOOL" lookup service "$1" username "$2" 2>/dev/null
}

store() {
  "$TOOL" store --label="Password for '$2' on '$1'" service "$1" username "$2" 2>/dev/null
}

# Each Antigravity window runs its own `agy --hub`, which reads the sign-in when it starts. A hub
# that ends on a signal is started again by its window, on its own port, so ending them is enough.
restart_hubs() {
  pkill -TERM -u "$(id -u)" -f -- '/agy --hub( |$)' >/dev/null 2>&1
}

has_item() {
  [[ -n "$(lookup "$1" "$2" | head -c 1)" ]]
}

if ! command -v "$TOOL" >/dev/null 2>&1; then
  emit '{"ok":false,"error":"keyring_unavailable"}'
  exit 0
fi

case "$ACTION" in
  status)
    if has_item vibe-usage antigravity-backup; then
      emit '{"ok":true,"hasBackup":true}'
    else
      emit '{"ok":true,"hasBackup":false}'
    fi
    ;;

  switch | swap)
    if [[ -z "$TOKEN_FILE" || ! -s "$TOKEN_FILE" ]]; then
      emit '{"ok":false,"error":"token_missing"}'
      exit 0
    fi
    # swap: the sign-in replaced is one the app lists, so the backup keeps what it holds.
    backed_up="false"
    if [[ "$ACTION" == switch ]] && has_item gemini antigravity; then
      if ! lookup gemini antigravity | store vibe-usage antigravity-backup; then
        emit '{"ok":false,"error":"backup_failed"}'
        exit 0
      fi
      backed_up="true"
    fi
    if ! store gemini antigravity <"$TOKEN_FILE"; then
      emit '{"ok":false,"error":"write_failed"}'
      exit 0
    fi
    restarted="false"
    restart_hubs && restarted="true"
    emit "{\"ok\":true,\"backedUp\":${backed_up},\"hubRestarted\":${restarted}}"
    ;;

  restore)
    if ! has_item vibe-usage antigravity-backup; then
      emit '{"ok":false,"error":"no_backup"}'
      exit 0
    fi
    if ! lookup vibe-usage antigravity-backup | store gemini antigravity; then
      emit '{"ok":false,"error":"write_failed"}'
      exit 0
    fi
    restarted="false"
    restart_hubs && restarted="true"
    emit "{\"ok\":true,\"hubRestarted\":${restarted}}"
    ;;

  *)
    emit '{"ok":false,"error":"switch_failed"}'
    ;;
esac
