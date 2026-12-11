#!/usr/bin/env bash
# Moves Tunemail's Supabase database to a NEW project (a new region).
#
# Written 10 Dec 2026 from Supabase's own guides (Backup and Restore using the CLI;
# Migrating Auth Users Between Projects). NOT YET RUN against a real project: the
# first run is the test, and it only reads the old database. The steps and the checks
# around it are in docs/supabase-move.md; read that first.
#
#   OLD_DB_URL=... NEW_DB_URL=... tools/supabase-move.sh dump      (reads OLD only)
#   NEW_DB_URL=...              tools/supabase-move.sh restore --yes   (writes NEW only)
#   OLD_DB_URL=... NEW_DB_URL=... tools/supabase-move.sh verify    (reads both)
#
# The two URLs are the projects' database connection strings (Connect panel, direct or
# session pooler, with the database password in them). They are read from the
# environment and never written to a file or printed here. Export them in your own
# terminal; do not paste them into a chat.
#
# What it carries: roles, the schema (tables, RLS policies, functions, triggers,
# grants), and the data of every schema, which includes auth.users with its hashed
# passwords and the storage METADATA. What it does not carry is listed in the runbook:
# storage files, Auth settings, SMTP, email templates, the Realtime publication.
#
# The dump holds every user's email and password hash. It goes to a folder OUTSIDE the
# repo (mode 700), and you delete it when the move is checked.

set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTDIR="${OUTDIR:-$HOME/supabase-move-$(date +%Y%m%d)}"

usage() {
  sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

die() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "missing '$1' ($2)"; }

require_url() {
  local name="$1" value="${!1:-}"
  [ -n "$value" ] || die "$name is not set (export it in this terminal first)"
  case "$value" in postgres://*|postgresql://*) ;; *) die "$name does not look like a postgres connection string" ;; esac
}

not_same() {
  [ "$OLD_DB_URL" != "$NEW_DB_URL" ] || die "OLD_DB_URL and NEW_DB_URL are the same: refusing"
}

# The CLI's flag for a direct connection string changed between versions
# (--db-url, and --remote in the guide of Dec 2026). Use whichever this one has.
dump_flag() {
  if supabase db dump --help 2>&1 | grep -q -- '--db-url'; then echo "--db-url"; else echo "--remote"; fi
}

q() { # q <url> <sql>  -> one value per line, no headers
  psql "$1" --no-psqlrc -v ON_ERROR_STOP=1 -At -c "$2"
}

cmd_dump() {
  require_url OLD_DB_URL
  need supabase "brew install supabase/tap/supabase"
  need docker "Docker Desktop must be running: the CLI runs pg_dump in a container"
  docker info >/dev/null 2>&1 || die "Docker is installed but not running"

  case "$OUTDIR" in "$REPO"|"$REPO"/*) die "OUTDIR is inside the repo ($OUTDIR): the dump holds password hashes" ;; esac
  [ ! -e "$OUTDIR/data.sql" ] || die "$OUTDIR/data.sql already exists: move it away or set OUTDIR"
  mkdir -p "$OUTDIR"; chmod 700 "$OUTDIR"

  local flag; flag="$(dump_flag)"
  echo "dumping the OLD project into $OUTDIR (read only on the old database)"
  supabase db dump "$flag" "$OLD_DB_URL" -f "$OUTDIR/roles.sql" --role-only
  supabase db dump "$flag" "$OLD_DB_URL" -f "$OUTDIR/schema.sql"
  supabase db dump "$flag" "$OLD_DB_URL" -f "$OUTDIR/data.sql" --use-copy --data-only
  chmod 600 "$OUTDIR"/*.sql
  ls -l "$OUTDIR"/*.sql
  echo "done. Next: create the new project, then: NEW_DB_URL=... $0 restore --yes"
}

cmd_restore() {
  require_url NEW_DB_URL
  need psql "brew install postgresql@17"
  [ "${1:-}" = "--yes" ] || die "restore writes to the NEW database: add --yes"
  for f in roles schema data; do [ -s "$OUTDIR/$f.sql" ] || die "missing $OUTDIR/$f.sql (run dump first, or set OUTDIR)"; done

  # A second restore on top of a filled project would fail halfway or, worse, double
  # rows. A fresh Supabase project has no tables of its own in public.
  local n; n="$(q "$NEW_DB_URL" "select count(*) from information_schema.tables where table_schema='public'")"
  [ "$n" = "0" ] || die "the NEW project already has $n table(s) in public: restore only into an empty project"

  echo "restoring into the NEW project, in one transaction (any error rolls everything back)"
  psql "$NEW_DB_URL" --no-psqlrc \
    --single-transaction \
    --variable ON_ERROR_STOP=1 \
    --file "$OUTDIR/roles.sql" \
    --file "$OUTDIR/schema.sql" \
    --command 'SET session_replication_role = replica' \
    --file "$OUTDIR/data.sql"
  echo "restored. Next: the by-hand list in docs/supabase-move.md, then: $0 verify"
}

cmd_verify() {
  require_url OLD_DB_URL; require_url NEW_DB_URL; not_same
  need psql "brew install postgresql@17"
  local bad=0

  row() { # row <label> <sql>   (the same query on both, compared)
    local a b
    a="$(q "$OLD_DB_URL" "$2")"; b="$(q "$NEW_DB_URL" "$2")"
    if [ "$a" = "$b" ]; then printf '  ok    %-34s %s\n' "$1" "$a"
    else printf '  DIFF  %-34s old=%s new=%s\n' "$1" "$a" "$b"; bad=1; fi
  }

  echo "rows per table (public, from the OLD list):"
  local t
  while IFS= read -r t; do
    [ -n "$t" ] || continue
    row "public.$t" "select count(*) from public.$t"
  done < <(q "$OLD_DB_URL" "select quote_ident(table_name) from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1")

  echo "auth and storage (metadata only):"
  row "auth.users"        "select count(*) from auth.users"
  row "auth.identities"   "select count(*) from auth.identities"
  row "storage.buckets"   "select count(*) from storage.buckets"
  row "storage.objects"   "select count(*) from storage.objects"
  row "bucket public flags" "select string_agg(id || '=' || public::text, ',' order by id) from storage.buckets"

  echo "schema fingerprint:"
  row "policies (public+storage)" "select count(*) from pg_policies where schemaname in ('public','storage')"
  row "functions in public"       "select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'"
  row "triggers on public tables" "select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and not t.tgisinternal"
  row "RLS-enabled tables"        "select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind='r' and c.relrowsecurity"
  row "grants to anon/authenticated" "select count(*) from information_schema.role_table_grants where table_schema='public' and grantee in ('anon','authenticated')"

  echo "NOT checked here: storage FILES, Auth settings, SMTP, templates, Realtime publication (runbook, section 5)."
  [ "$bad" = 0 ] && echo "all equal" || { echo "differences found: do not switch over"; exit 1; }
}

case "${1:-}" in
  dump)    cmd_dump ;;
  restore) shift; cmd_restore "$@" ;;
  verify)  cmd_verify ;;
  *)       usage ;;
esac
