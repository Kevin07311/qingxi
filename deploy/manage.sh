#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
APP_ROOT=/srv/apps/qingxi
DATA_ROOT=/srv/data/qingxi
ENV_FILE=/srv/secrets/qingxi.env
mkdir -p "$DATA_ROOT/backups"
exec 9>"$DATA_ROOT/operation.lock"
flock -n 9 || { echo 'Another qingxi operation is running' >&2; exit 1; }
release=$(readlink -f "$APP_ROOT/current")
valid_release() {
  case "$1" in "$APP_ROOT/releases/"*) test -f "$1/compose.yml" && test -f "$1/release.env";; *) return 1;; esac
}
valid_release "$release" || { echo 'Invalid current release' >&2; exit 1; }
compose() { docker compose -p qingxi --project-directory "$release" --env-file "$ENV_FILE" --env-file "$release/release.env" -f "$release/compose.yml" "$@"; }
resume=0
restore_db=
recovery_backup=
check_dir=
resume_services() { compose up -d --no-deps --force-recreate --wait --wait-timeout 90 api worker; }
cleanup() {
  code=$?
  trap - EXIT
  set +e
  if test -n "$restore_db"; then compose exec -T db dropdb -U qingxi --if-exists "$restore_db"; fi
  if test -n "$check_dir" && test -d "$check_dir"; then rm -r -- "$check_dir"; fi
  if test "$code" != 0 && test -n "$recovery_backup"; then
    echo 'Recovering the pre-operation snapshot' >&2
    (set -e; restore_data "$recovery_backup"; resume_services)
    recovery_code=$?
    resume=0
    test "$recovery_code" = 0 || echo 'Recovery failed; keep API and worker stopped and use the recorded backup' >&2
  fi
  if test "$resume" = 1; then resume_services || code=1; fi
  exit "$code"
}
trap cleanup EXIT
counts() {
  compose exec -T db psql -U qingxi -d "$1" -v ON_ERROR_STOP=1 -Atc "SELECT 'migrations='||count(*) FROM schema_migrations; SELECT 'work_orders='||count(*) FROM work_orders; SELECT 'reports='||count(*) FROM report_versions; SELECT 'media='||count(*) FROM media_evidence; SELECT 'feedback='||count(*) FROM feedback;"
}
backup() {
  backup_dir="$DATA_ROOT/backups/$(date -u +%Y%m%dT%H%M%SZ)-$$"
  mkdir -m 700 "$backup_dir"
  resume=1
  compose stop api worker
  compose exec -T db pg_dump -U qingxi -d qingxi -Fc >"$backup_dir/database.dump"
  tar -C "$DATA_ROOT" -czf "$backup_dir/files.tgz" files
  (cd "$DATA_ROOT" && find files -type f -print0 | sort -z | xargs -0 -r sha256sum) >"$backup_dir/files.SHA256SUMS"
  counts qingxi >"$backup_dir/row-counts.txt"
  cp "$ENV_FILE" "$backup_dir/qingxi.env"
  cp "$release/compose.yml" "$release/release.env" "$backup_dir/"
  printf '%s\n' "$release" >"$backup_dir/release-path"
  image_tag=$(sed -n 's/^QINGXI_IMAGE=//p' "$release/release.env")
  image_tag=${image_tag%$'\r'}
  docker image inspect "$image_tag" --format '{{.Id}}' >"$backup_dir/image-id"
  (cd "$backup_dir" && sha256sum database.dump files.tgz files.SHA256SUMS row-counts.txt qingxi.env compose.yml release.env release-path image-id >SHA256SUMS)
  touch "$backup_dir/COMPLETE"
  compose up -d --no-deps --wait --wait-timeout 90 api worker
  resume=0
  printf 'BACKUP=%s\n' "$backup_dir"
}
validate_backup() {
  backup_source=$(realpath -e "$1")
  case "$backup_source" in "$DATA_ROOT/backups/"*) ;; *) echo 'Invalid backup directory' >&2; exit 1;; esac
  test -f "$backup_source/COMPLETE"
  (cd "$backup_source" && sha256sum -c SHA256SUMS)
  tar -tzf "$backup_source/files.tgz" | awk '$0 !~ /^files(\/|$)/ || $0 ~ /(^|\/)\.\.(\/|$)/ {bad=1} END {exit bad}'
}
restore_data() {
  validate_backup "$1"
  target_release=$(cat "$backup_source/release-path")
  valid_release "$target_release"
  cmp "$backup_source/compose.yml" "$target_release/compose.yml"
  cmp "$backup_source/release.env" "$target_release/release.env"
  expected_image=$(cat "$backup_source/image-id")
  image_tag=$(sed -n 's/^QINGXI_IMAGE=//p' "$target_release/release.env")
  image_tag=${image_tag%$'\r'}
  actual_image=$(docker image inspect "$image_tag" --format '{{.Id}}')
  test "${actual_image#sha256:}" = "${expected_image#sha256:}"
  compose stop api worker
  staging=$(mktemp -d "$DATA_ROOT/restore.XXXXXX")
  tar -xzf "$backup_source/files.tgz" -C "$staging" --no-same-owner
  (cd "$staging" && sha256sum -c "$backup_source/files.SHA256SUMS")
  chown -R 1000:1000 "$staging/files"
  restore_db=qingxi_restore_$
  compose exec -T db createdb -U qingxi "$restore_db"
  compose exec -T db pg_restore -U qingxi -d "$restore_db" --single-transaction --exit-on-error --no-owner --no-privileges <"$backup_source/database.dump"
  counts "$restore_db" >"$staging/row-counts.txt"
  cmp "$staging/row-counts.txt" "$backup_source/row-counts.txt"
  previous_db=qingxi_pre_restore_$(date -u +%s)_$
  compose exec -T db psql -U qingxi -d postgres -v ON_ERROR_STOP=1 -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='qingxi' AND pid<>pg_backend_pid();" >/dev/null
  compose exec -T db psql -U qingxi -d postgres -v ON_ERROR_STOP=1 -c "BEGIN; ALTER DATABASE qingxi RENAME TO $previous_db; ALTER DATABASE $restore_db RENAME TO qingxi; COMMIT;"
  restore_db=
  printf 'PREVIOUS_DATABASE=%s\n' "$previous_db"
  if test -d "$DATA_ROOT/files"; then mv "$DATA_ROOT/files" "$DATA_ROOT/files.pre-restore.$(date -u +%Y%m%dT%H%M%SZ).$$"; fi
  mv "$staging/files" "$DATA_ROOT/files"
  rm "$staging/row-counts.txt"
  rmdir "$staging"
  install -m 600 "$backup_source/qingxi.env" "$ENV_FILE"
  release=$target_release
  ln -sfn "$release" "$APP_ROOT/current.next"
  mv -Tf "$APP_ROOT/current.next" "$APP_ROOT/current"
}
case "${1:-}" in
  backup) backup;;
  restore-check)
    validate_backup "${2:?backup directory required}"
    restore_db=qingxi_restore_$$
    compose exec -T db createdb -U qingxi "$restore_db"
    compose exec -T db pg_restore -U qingxi -d "$restore_db" --single-transaction --exit-on-error --no-owner --no-privileges <"$backup_source/database.dump"
    check_dir=$(mktemp -d "$DATA_ROOT/backups/restore-check.XXXXXX")
    counts "$restore_db" >"$check_dir/row-counts.txt"
    cmp "$check_dir/row-counts.txt" "$backup_source/row-counts.txt"
    cat "$check_dir/row-counts.txt"
    tar -xzf "$backup_source/files.tgz" -C "$check_dir" --no-same-owner
    (cd "$check_dir" && sha256sum -c "$backup_source/files.SHA256SUMS")
    echo RESTORE_CHECK_OK;;
  restore)
    validate_backup "${2:?backup directory required}"
    saved_source=$backup_source
    backup
    recovery_backup=$backup_dir
    restore_data "$saved_source"
    resume_services
    recovery_backup=
    echo RESTORE_OK;;
  activate)
    target_release=$(realpath -e "${2:?release directory required}")
    valid_release "$target_release"
    saved_target=$target_release
    backup
    recovery_backup=$backup_dir
    release=$saved_target
    compose config --quiet
    compose up -d --wait --wait-timeout 120
    ln -sfn "$release" "$APP_ROOT/current.next"
    mv -Tf "$APP_ROOT/current.next" "$APP_ROOT/current"
    recovery_backup=
    echo ACTIVATE_OK;;
  status) compose ps;;
  *) echo 'Usage: manage.sh backup | restore-check BACKUP | restore BACKUP | activate RELEASE | status' >&2; exit 2;;
esac
