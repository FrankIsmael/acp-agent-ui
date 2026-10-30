#!/usr/bin/env bash
# Nightly backup of the app's .data (conversation ids, titles, extensions, demo
# guests, WhatsApp credentials) to Oracle Object Storage. Runs as root from
# acp-backup.timer, or by hand: `sudo systemctl start acp-backup`.
# See docs/oracle-deployment.md#automatic-backups.
#
# SQLite files are copied with `.backup`, so a copy taken while the app writes
# is still consistent, and as uid 1000 so no root-owned -wal/-shm files are left
# in .data. The archive is encrypted to a public key whose private half never
# lives on this VM (.data holds WhatsApp credentials), then uploaded through a
# write-only pre-authenticated request (BACKUP_PAR_URL, /etc/acp-backup.env).
# The PAR URL is a secret: nothing here prints it.
#
# Everything lives in main() so bash parses the whole file before a deploy's
# `git merge` can rewrite it mid-run.
set -Eeuo pipefail
trap 'echo "failed at line $LINENO: $BASH_COMMAND"' ERR

readonly DATA=${ACP_DATA:-/home/opc/acp-agent-ui/.data}
readonly LOCAL=${ACP_BACKUP_DIR:-/var/backups/acp-agent-ui}
readonly KEY=${ACP_BACKUP_KEY:-/etc/acp-backup.pub.asc}
# Archives kept on the VM for a quick restore; the bucket's lifecycle rule
# decides how long the uploaded ones live.
readonly KEEP=3

as_app() {
  setpriv --reuid=1000 --regid=1000 --clear-groups "$@"
}

main() {
  : "${BACKUP_PAR_URL:?BACKUP_PAR_URL is not set (see /etc/acp-backup.env)}"
  [ -r "$KEY" ] || { echo "missing public key $KEY"; exit 1; }

  local name file rel dest
  # Not local: the EXIT trap runs after main returns.
  stage=$(mktemp -d)
  trap 'rm -rf "$stage"' EXIT
  mkdir -m 700 "$stage/gnupg"
  mkdir "$stage/data"
  chown 1000:1000 "$stage/data"

  while IFS= read -r -d '' file; do
    rel=${file#"$DATA"/}
    case $rel in *-wal | *-shm | *-journal) continue ;; esac
    dest=$stage/data/$rel
    as_app mkdir -p "$(dirname "$dest")"
    if [ "$(head -c 15 "$file")" = 'SQLite format 3' ]; then
      as_app sqlite3 "$file" ".backup '$dest'"
      # The copy keeps WAL mode, and opening it would add -wal/-shm to the
      # archive. The app turns WAL back on when it opens the restored file.
      as_app sqlite3 "$dest" 'PRAGMA journal_mode = DELETE' >/dev/null
      rm -f "$dest-wal" "$dest-shm"
      if [ "$(as_app sqlite3 "$dest" 'PRAGMA integrity_check')" != ok ]; then
        echo "integrity check failed: $rel"
        exit 1
      fi
    else
      as_app cp -p "$file" "$dest"
    fi
  done < <(find "$DATA" -type f -print0)

  name=acp-data-$(date -u +%Y%m%dT%H%M%SZ).tgz.gpg
  mkdir -p -m 700 "$LOCAL"
  tar -C "$stage" -czf - data |
    gpg --homedir "$stage/gnupg" --batch --yes --quiet --trust-model always \
      --recipient-file "$KEY" --output "$LOCAL/$name" --encrypt

  curl -fsS --retry 3 -T "$LOCAL/$name" "${BACKUP_PAR_URL%/}/$name"

  ls -1t "$LOCAL"/acp-data-*.tgz.gpg | tail -n +$((KEEP + 1)) | xargs -r rm --
  echo "uploaded $name ($(du -h "$LOCAL/$name" | cut -f1))"
}

main "$@"
