#!/usr/bin/env bash
# Daily backup of .data to OCI Object Storage, off the VM.
# Runs as uid 1000 (the app's `node` user, owner of .data) from
# acp-backup.timer, or by hand (see docs/oracle-deployment.md, "Backups").
#
# Each SQLite file gets a consistent copy with `sqlite3 .backup`, which is safe
# while the app writes to it (WAL included); the rest of .data (the WhatsApp
# session) is copied as is. All of it goes into one acp-data-<UTC time>.tgz
# with a top-level .data/, uploaded to the bucket, and objects older than
# BACKUP_KEEP_DAYS are deleted from it.
#
# Settings (environment, e.g. /etc/acp-backup.env):
#   BACKUP_BUCKET     bucket name (required)
#   BACKUP_KEEP_DAYS  days of copies to keep (default 14)
#   BACKUP_PREFIX     object name prefix (default acp-data/)
#   BACKUP_DATA_DIR   folder to back up (default .data next to this checkout)
#   OCI_NAMESPACE     Object Storage namespace (default: the CLI looks it up)
#   OCI_CLI_AUTH      oci CLI auth (default instance_principal)
#   OCI_CLI           oci CLI command (default oci; the tests use a fake)
#   BACKUP_UID        uid it must run as (default 1000)
#
# Any failure exits non-zero with the reason on stderr, which systemd sends
# to journalctl -u acp-backup.
set -Eeuo pipefail
trap 'echo "backup failed at line $LINENO: $BASH_COMMAND" >&2' ERR

fail() {
  echo "backup failed: $*" >&2
  exit 1
}

oci_os() {
  local ns=()
  if [ -n "${OCI_NAMESPACE:-}" ]; then ns=(--namespace-name "$OCI_NAMESPACE"); fi
  "${OCI_CLI:-oci}" os object "$@" --auth "${OCI_CLI_AUTH:-instance_principal}" \
    --bucket-name "$BACKUP_BUCKET" "${ns[@]}"
}

main() {
  local data=${BACKUP_DATA_DIR:-$(cd "$(dirname "$0")/../.." && pwd)/.data}
  local keep=${BACKUP_KEEP_DAYS:-14}
  local prefix=${BACKUP_PREFIX:-acp-data/}
  [ -n "${BACKUP_BUCKET:-}" ] || fail "BACKUP_BUCKET is not set"
  [[ $keep =~ ^[0-9]+$ ]] || fail "BACKUP_KEEP_DAYS must be a number of days, got '$keep'"
  [ -d "$data" ] || fail "$data does not exist"
  # As root, sqlite3 would leave root-owned -wal/-shm files and break the app.
  [ "$(id -u)" = "${BACKUP_UID:-1000}" ] || fail "run as uid ${BACKUP_UID:-1000}, not $(id -u)"

  local work
  work=$(mktemp -d "${TMPDIR:-/var/tmp}/acp-backup.XXXXXX")
  # shellcheck disable=SC2064
  trap "rm -rf '$work'" EXIT
  mkdir "$work/.data"

  # Everything but the databases (and their -wal/-shm/-journal), as is.
  tar -C "$data" --exclude='*.db' --exclude='*.db-*' --exclude='*.sqlite' --exclude='*.sqlite-*' \
    -cf - . | tar -C "$work/.data" -xf -

  local count=0 db rel copy check
  while IFS= read -r -d '' db; do
    rel=${db#"$data"/}
    copy="$work/.data/$rel"
    mkdir -p "$(dirname "$copy")"
    sqlite3 -bail "$db" ".timeout 10000" ".backup '$copy'" || fail "could not copy $rel"
    check=$(sqlite3 "$copy" 'PRAGMA integrity_check;') || fail "could not check the copy of $rel"
    [ "$check" = ok ] || fail "copy of $rel failed integrity_check: $check"
    count=$((count + 1))
  done < <(find "$data" -type f \( -name '*.db' -o -name '*.sqlite' \) -print0)

  local name
  name="acp-data-$(date -u +%Y%m%dT%H%M%SZ).tgz"
  tar -C "$work" -czf "$work/$name" .data
  oci_os put --name "$prefix$name" --file "$work/$name" --force >/dev/null ||
    fail "upload of $prefix$name to bucket $BACKUP_BUCKET failed"
  echo "uploaded $prefix$name ($count databases, $(du -h "$work/$name" | cut -f1))"

  # Names carry the UTC time, so they compare as text against the cutoff.
  local cutoff old listing removed=0
  cutoff="acp-data-$(date -u -d "-$keep days" +%Y%m%dT%H%M%SZ).tgz"
  listing=$(oci_os list --prefix "$prefix" --all --query 'join(`"\n"`, data[].name)' --raw-output) ||
    fail "could not list bucket $BACKUP_BUCKET to delete old copies"
  while IFS= read -r old; do
    [[ ${old#"$prefix"} =~ ^acp-data-[0-9]{8}T[0-9]{6}Z\.tgz$ ]] || continue
    [[ ${old#"$prefix"} < $cutoff ]] || continue
    oci_os delete --object-name "$old" --force >/dev/null || fail "could not delete old copy $old"
    echo "deleted $old"
    removed=$((removed + 1))
  done <<<"$listing"
  echo "kept the last $keep days; deleted $removed old copies"
}

main "$@"
