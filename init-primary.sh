#!/bin/bash
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<-SQL
    CREATE ROLE replicator WITH REPLICATION LOGIN PASSWORD 'secret';
SQL

# Allow replication connections from any host in the Docker network
echo "host replication replicator all md5" >> "$PGDATA/pg_hba.conf"

pg_ctl reload
