#!/bin/bash
set -e

DATA_DIR="/var/lib/postgresql/data"

if [ ! -s "$DATA_DIR/PG_VERSION" ]; then
    rm -rf "$DATA_DIR"/*
    chown postgres:postgres "$DATA_DIR"
    chmod 0700 "$DATA_DIR"

    # Stagger base backups slightly to avoid WAL contention
    RANDOM_DELAY=$((RANDOM % 5))
    sleep "$RANDOM_DELAY"

    # No named replication slot -- wal_keep_size on primary ensures WAL retention.
    # This lets us scale replicas freely without pre-creating slots.
    gosu postgres pg_basebackup \
        -h pg_primary \
        -U replicator \
        -D "$DATA_DIR" \
        -Fp -Xs -P -R
fi

exec gosu postgres postgres \
    -c hot_standby=on \
    -c shared_buffers=128MB \
    -c effective_cache_size=384MB \
    -c work_mem=8MB \
    -c max_connections=200 \
    -c random_page_cost=1.1
