#!/bin/sh
# Runs ON the EC2 host via SSM. Read-only: exports every PaperBoy table as JSON
# lines (one file per table) into a private temp dir, then tars + gzips it.
# Output path is printed; nothing in production is modified.
set -eu
P=postgres-okly7zliqycgdxrgrlhb2xba
OUT=/tmp/paperboy-export
rm -rf "$OUT" && mkdir -m 700 "$OUT"
TABLES=$(docker exec "$P" sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d paperboy -Atc "select tablename from pg_tables where schemaname = '\''public'\'' order by 1"')
for t in $TABLES; do
  docker exec "$P" sh -c "psql -U \"\${POSTGRES_USER:-postgres}\" -d paperboy -Atc \"copy (select row_to_json(x) from \\\"$t\\\" x) to stdout\"" > "$OUT/$t.jsonl"
done
docker exec "$P" sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d paperboy -Atc "select relname, n_live_tup from pg_stat_user_tables order by 1"' > "$OUT/_counts.txt"
tar -C /tmp -czf /tmp/paperboy-export.tgz paperboy-export
chmod 600 /tmp/paperboy-export.tgz
rm -rf "$OUT"
ls -l /tmp/paperboy-export.tgz
sha256sum /tmp/paperboy-export.tgz
