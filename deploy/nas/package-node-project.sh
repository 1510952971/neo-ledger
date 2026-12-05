#!/usr/bin/env bash
set -euo pipefail

repo_root="$(git rev-parse --show-toplevel)"
cd "$repo_root"

output_dir="${1:-$repo_root/release-artifacts/nas-upload}"
mkdir -p "$output_dir"
output_dir="$(cd "$output_dir" && pwd)"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
output="$output_dir/neo-ledger-nas-node-$stamp.zip"
staging="$(mktemp -d "${TMPDIR:-/tmp}/neo-ledger-node-package.XXXXXX")"
trap 'rm -rf "$staging"' EXIT

mkdir -p "$staging/neo-ledger-node-source"
rsync -a --delete \
  --exclude='.git/' \
  --exclude='node_modules/' \
  --exclude='.next/' \
  --exclude='.vinext/' \
  --exclude='.wrangler/' \
  --exclude='apps/' \
  --exclude='android-companion/.gradle/' \
  --exclude='android-companion/app/build/' \
  --exclude='data/' \
  --exclude='backup/' \
  --exclude='backups/' \
  --exclude='config/' \
  --exclude='secrets/' \
  --exclude='.oci/' \
  --exclude='release-artifacts/' \
  --exclude='deploy/production.env' \
  --exclude='app/api/auth/invites/' \
  --exclude='docker-compose.yml' \
  --exclude='outputs/' \
  --exclude='work/' \
  --exclude='.env*' \
  --exclude='*.env' \
  --exclude='*.env.*' \
  --exclude='.npmrc' \
  --exclude='*.sqlite' \
  --exclude='*.sqlite-*' \
  --exclude='*.db' \
  --exclude='*.db-*' \
  --exclude='*.sql' \
  --exclude='*.pem' \
  --exclude='*.key' \
  --exclude='*.zip' \
  --exclude='*.tar' \
  --exclude='*.tar.gz' \
  --exclude='*.tgz' \
  --exclude='*.tsbuildinfo' \
  --exclude='.DS_Store' \
  ./ "$staging/neo-ledger-node-source/"

cp deploy/nas/compose.nas-root.yml "$staging/docker-compose.nas-node.yml"

if find "$staging" -type f \( -name '.env' -o -name '.env.*' -o -name '*.env' -o -name '*.env.*' -o -name '*.sqlite' -o -name '*.sqlite-*' -o -name '*.db' -o -name '*.db-*' -o -name '*.pem' -o -name '*.key' \) -print -quit | rg . >/dev/null; then
  echo "Refusing to package a database, environment file, or private key." >&2
  exit 1
fi

(
  cd "$staging"
  zip -qr "$output" . -x '*/.DS_Store'
)

echo "Created NAS Node project package: $output"
du -h "$output"
