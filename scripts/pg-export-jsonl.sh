#!/bin/sh
# Runs on the host of the Postgres container. Read-only: exports every PaperBoy
# table as JSON lines (one file per table) into a private temp dir, then tars +
# gzips it. Usage: POSTGRES_CONTAINER=<container> sh scripts/pg-export-jsonl.sh
# Output path is printed; nothing in production is modified.
set -eu
P=${POSTGRES_CONTAINER:?Set POSTGRES_CONTAINER to the name of the Postgres container.}
OUT=/tmp/paperboy-export
rm -rf "$OUT" && mkdir -m 700 "$OUT"
TABLES=$(docker exec "$P" sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d paperboy -Atc "select tablename from pg_tables where schemaname = '\''public'\'' order by 1"')
: > "$OUT/_counts.txt"
for t in $TABLES; do
  # Counted, as the number that Postgres keeps itself is an estimate.
  docker exec "$P" sh -c "psql -U \"\${POSTGRES_USER:-postgres}\" -d paperboy -Atc \"select '$t', count(*) from \\\"$t\\\"\"" >> "$OUT/_counts.txt"
  docker exec "$P" sh -c "psql -U \"\${POSTGRES_USER:-postgres}\" -d paperboy -Atc \"copy (select row_to_json(x) from \\\"$t\\\" x) to stdout\"" > "$OUT/$t.jsonl"
done
tar -C /tmp -czf /tmp/paperboy-export.tgz paperboy-export
chmod 600 /tmp/paperboy-export.tgz
rm -rf "$OUT"
ls -l /tmp/paperboy-export.tgz
sha256sum /tmp/paperboy-export.tgz
