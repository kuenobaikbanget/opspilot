#!/usr/bin/env bash
# OpsPilot database backup: compressed pg_dump custom-format archive + SHA-256 sidecar.
# Optionally encrypted at rest (AES-256-GCM) into a `.dump.enc` archive.
#
# Usage:
#   DATABASE_URL=postgres://user:pass@host:5432/opspilot tools/backup-db.sh [output-dir]
#
# Environment:
#   DATABASE_URL   (required) PostgreSQL connection URL for the source database.
#   BACKUP_DIR     Output directory (default: ./backups). Created if missing.
#   PG_DUMP_BIN    pg_dump binary (default: pg_dump). Use the same major version as the
#                  server when possible: pg_dump >= 17 embeds `SET transaction_timeout = 0;`
#                  in the archive, which servers < 17 reject at restore time (restore-db.sh
#                  tolerates exactly that one error). A wrapper (e.g. `docker exec <pg-container>
#                  pg_dump`) must handle the -f path itself (stream to stdout and redirect),
#                  because the path is not shared with the container.
#   At-rest encryption (optional, authenticated AES-256-GCM via tools/backup-crypto.ts):
#     BACKUP_ENCRYPT=1            force encryption; fails closed when no valid key is set.
#     BACKUP_ENCRYPTION_KEY       inline key: 64 hex chars or base64 of 32 bytes (raw AES-256
#                                 key) or a passphrase (>= 8 chars, PBKDF2-SHA-256). Setting it
#                                 (even empty) requests encryption and fails closed when empty.
#     BACKUP_ENCRYPTION_KEY_FILE  file holding the same key formats (e.g. `openssl rand -base64 32`).
#                                 Exactly one of KEY / KEY_FILE may be set.
#     BUN_BIN                     bun binary for the crypto helper (default: bun on PATH).
#                                 Required only when encryption is requested.
#
# Output: <BACKUP_DIR>/opspilot-<UTC timestamp>.dump[.enc] plus matching .sha256 sidecar.
# The sidecar uses the standard `sha256sum -c` format over the final archive (encrypted or
# not) and is verified by restore-db.sh before any restore is attempted. Existing files are
# never overwritten. Encrypted archives and the plaintext staging file are mode 0600.
set -euo pipefail
umask 077

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "error: DATABASE_URL is required" >&2
  exit 2
fi

backup_dir="${1:-${BACKUP_DIR:-./backups}}"
pg_dump_bin="${PG_DUMP_BIN:-pg_dump}"
mkdir -p "$backup_dir"

# --- Resolve the encryption request (fail closed) ---
# Encryption is requested by BACKUP_ENCRYPT=1|true|yes (case-insensitive) or by setting
# either key variable (a set-but-empty key variable still requests encryption and is rejected
# below by the key check). Any unrecognized BACKUP_ENCRYPT value fails closed instead of
# silently falling back to a plaintext dump.
encrypt=0
backup_encrypt_lc="$(printf '%s' "${BACKUP_ENCRYPT:-}" | tr '[:upper:]' '[:lower:]')"
case "$backup_encrypt_lc" in
  ""|0|false|no) ;;
  1|true|yes) encrypt=1 ;;
  *)
    echo "error: invalid BACKUP_ENCRYPT value '${BACKUP_ENCRYPT}' (expected 1|true|yes or 0|false|no)" >&2
    exit 2
    ;;
esac
if [[ -n "${BACKUP_ENCRYPTION_KEY:-}" || -n "${BACKUP_ENCRYPTION_KEY_FILE:-}" ]]; then
  encrypt=1
fi
if [[ "${BACKUP_ENCRYPTION_KEY+x}" == "x" || "${BACKUP_ENCRYPTION_KEY_FILE+x}" == "x" ]]; then
  encrypt=1
fi

bun_bin=""
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ "$encrypt" -eq 1 ]]; then
  bun_bin="${BUN_BIN:-$(command -v bun || true)}"
  if [[ -z "$bun_bin" ]]; then
    echo "error: encrypted backups need the Bun runtime for AES-256-GCM (set BUN_BIN or add bun to PATH)" >&2
    exit 2
  fi
  # Fail closed BEFORE dumping anything when the key is missing, empty or unreadable.
  if ! "$bun_bin" "$script_dir/backup-crypto.ts" check; then
    echo "error: backup encryption requested but no valid key (set BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE to a non-empty value)" >&2
    exit 2
  fi
fi

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
if [[ "$encrypt" -eq 1 ]]; then
  dump_file="$backup_dir/opspilot-$stamp.dump.enc"
else
  dump_file="$backup_dir/opspilot-$stamp.dump"
fi
sidecar="$dump_file.sha256"
other_file="$backup_dir/opspilot-$stamp.dump"
other_sidecar="$other_file.sha256"

if [[ -e "$dump_file" || -e "$sidecar" || -e "$other_file" || -e "$other_sidecar" ]]; then
  echo "error: $dump_file (or its plain .dump counterpart) already exists; refusing to overwrite" >&2
  exit 1
fi

# Stage the plaintext dump in a mode-0600 temp file so it never sits in the output
# directory unencrypted when encryption is requested.
tmp_dump="$(mktemp "$backup_dir/.opspilot-dump.XXXXXX")"
trap 'rm -f "$tmp_dump"' EXIT

# -Fc: compressed custom format (random-access, restorable with pg_restore).
# -Z 6: compression level. --no-owner --no-privileges: portable across roles.
if ! "$pg_dump_bin" -Fc -Z 6 --no-owner --no-privileges -d "$DATABASE_URL" -f "$tmp_dump"; then
  rm -f "$tmp_dump"
  echo "error: pg_dump failed; partial archive removed" >&2
  exit 1
fi

if [[ "$encrypt" -eq 1 ]]; then
  if ! "$bun_bin" "$script_dir/backup-crypto.ts" encrypt "$tmp_dump" "$dump_file"; then
    rm -f "$tmp_dump" "$dump_file"
    echo "error: encryption failed; no backup written" >&2
    exit 1
  fi
  rm -f "$tmp_dump"
  chmod 600 "$dump_file"
else
  mv "$tmp_dump" "$dump_file"
  chmod 600 "$dump_file"
fi

# SHA-256 sidecar in sha256sum format so `sha256sum -c` works out of the box.
# The sidecar always covers the final archive bytes (the .enc file when encrypted).
(cd "$backup_dir" && sha256sum "$(basename "$dump_file")" > "$(basename "$sidecar")")
chmod 644 "$sidecar"

echo "backup written: $dump_file"
if [[ "$encrypt" -eq 1 ]]; then
  echo "encryption:     AES-256-GCM (key from ${BACKUP_ENCRYPTION_KEY_FILE:+BACKUP_ENCRYPTION_KEY_FILE}${BACKUP_ENCRYPTION_KEY:+BACKUP_ENCRYPTION_KEY}${BACKUP_ENCRYPT:+BACKUP_ENCRYPT})"
fi
echo "checksum:       $sidecar"
