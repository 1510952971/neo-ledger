#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="$ROOT_DIR/backup"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
ARCHIVE="$BACKUP_DIR/neo-ledger-$STAMP.tar.gz"
PARTIAL="$ARCHIVE.partial"
LOCK_FILE="$BACKUP_DIR/.backup.lock"
MAX_BACKUPS=3

umask 077
mkdir -p "$BACKUP_DIR" "$ROOT_DIR/data" "$ROOT_DIR/config" "$ROOT_DIR/secrets"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "A Neo Ledger backup is already running; leaving it untouched." >&2
  exit 1
fi

cd "$ROOT_DIR"
sudo docker compose -f compose.yml --env-file .env stop neo-ledger
restart_app() {
  sudo docker compose -f compose.yml --env-file .env start neo-ledger >/dev/null || true
  sudo rm -f "$PARTIAL"
}
trap restart_app EXIT

sudo tar -czf "$PARTIAL" \
  data config secrets .env compose.yml backup.sh \
  neo-ledger-backup.service neo-ledger-backup.timer
sudo tar -tzf "$PARTIAL" >/dev/null
sudo mv "$PARTIAL" "$ARCHIVE"
sudo sha256sum "$ARCHIVE" | sudo tee "$ARCHIVE.sha256" >/dev/null
sudo sha256sum --check "$ARCHIVE.sha256"
sudo chown opc:opc "$ARCHIVE" "$ARCHIVE.sha256"

mapfile -t old_archives < <(
  find "$BACKUP_DIR" -maxdepth 1 -type f -name 'neo-ledger-*.tar.gz' -printf '%T@ %p\n' \
    | sort -rn | tail -n +$((MAX_BACKUPS + 1)) | cut -d' ' -f2-
)
for old_archive in "${old_archives[@]}"; do
  rm -f -- "$old_archive" "$old_archive.sha256"
done

echo "Neo Ledger backup created: $ARCHIVE"
