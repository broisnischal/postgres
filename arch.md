# PostgreSQL Read Replicas: A Production Architecture Guide

## The Problem

Your app is growing. Reads outnumber writes 10:1 (typical for most apps). The primary database is
serving both writes AND reads, and it's starting to buckle under load. You need to offload reads to
copies of your database without losing consistency.

That's what read replicas solve.

## How PostgreSQL Streaming Replication Actually Works

Every change to a PostgreSQL database (INSERT, UPDATE, DELETE, DDL) is first written to a sequential
log called the **WAL (Write-Ahead Log)** before it touches the actual data files. This is the same
mechanism Postgres uses for crash recovery.

Streaming replication exploits this:

```
Primary                              Replica
┌─────────────────┐                ┌─────────────────┐
│ App writes data  │                │                 │
│       │          │                │                 │
│       ▼          │   TCP stream   │                 │
│   WAL records ───┼───────────────►│  Replay WAL     │
│       │          │   (real-time)  │       │         │
│       ▼          │                │       ▼         │
│   Data files     │                │   Data files    │
│   (source of     │                │   (identical    │
│    truth)        │                │    copy)        │
└─────────────────┘                └─────────────────┘
     READ/WRITE                        READ-ONLY
```

1. **WAL generation** -- Primary writes every mutation to WAL as usual.
2. **WAL streaming** -- A `wal_sender` process on the primary streams WAL records over a persistent
   TCP connection to the replica.
3. **WAL replay** -- The replica's `wal_receiver` process receives records and replays them,
   applying the same changes to its own data files.
4. **Hot standby** -- With `hot_standby=on`, the replica accepts read-only SQL queries while
   replaying, so it serves live traffic.

The replica is **always in recovery mode**. It never "finishes" recovery -- it's perpetually
catching up to the primary in real-time. The lag is typically under 1ms on a healthy network.

## The Architecture for Production Scale

For a system handling 500k+ operations/second, you can't just point your app at raw Postgres. You
need connection pooling, load balancing, and proper tuning. Here's the production stack:

```
                    ┌─────────────────────┐
                    │     Application     │
                    └──────┬────────┬─────┘
                           │        │
                    WRITES │        │ READS
                           │        │
                    ┌──────▼──┐  ┌──▼──────────┐
                    │PgBouncer│  │  PgBouncer   │
                    │(primary)│  │  (replicas)  │
                    │  :6432  │  │    :6433     │
                    └────┬────┘  └──────┬───────┘
                         │              │
                    ┌────▼────┐  ┌──────▼───────┐
                    │ Primary │  │   HAProxy    │
                    │  :5432  │  │    :5430     │
                    └────┬────┘  └──┬───┬───┬───┘
                         │         │   │   │
                    WAL  │    ┌────▼┐ ┌▼┐ ┌▼────┐
                 streaming   │ R-1 │ │…│ │ R-N │
                         │    └─────┘ └─┘ └─────┘
                         │
                         └─── wal_keep_size retains WAL
                              until all replicas catch up
```

### Layer 1: PgBouncer (Connection Pooling)

**Why it's critical:** PostgreSQL forks a new OS process for every connection. At 1000 concurrent
connections, that's 1000 processes eating CPU and RAM. At 10,000 it's game over.

PgBouncer sits between your app and Postgres. Your app opens thousands of connections to PgBouncer
(cheap -- they're just TCP sockets). PgBouncer multiplexes them into a small pool of actual Postgres
connections (50-100).

**Pool mode: `transaction`** -- A Postgres connection is assigned to a client only for the duration
of a transaction, then returned to the pool. This is the sweet spot for web apps.

```
1000 app connections → PgBouncer → 50 Postgres connections
```

This alone can 10x your throughput without touching Postgres.

### Layer 2: HAProxy (Read Load Balancing)

HAProxy distributes read connections across all replicas using `leastconn` (least active
connections). Key features:

- **Health checks** (`option pgsql-check`) -- sends a Postgres protocol check every 3s. If a
  replica is down, HAProxy stops routing to it within 9 seconds.
- **Auto-discovery** (`server-template` + Docker DNS) -- when you scale replicas up or down,
  HAProxy resolves the new IPs automatically. No config changes needed.
- **Stats dashboard** -- real-time visibility at `http://localhost:8404/stats`.

### Layer 3: PostgreSQL Tuning

Key parameters for high throughput:

| Parameter | Value | Why |
|---|---|---|
| `shared_buffers` | 25% of RAM | Postgres's own page cache |
| `effective_cache_size` | 75% of RAM | Tells query planner how much OS cache to expect |
| `work_mem` | 16-64MB | Per-sort/hash memory (careful: multiplied by connections) |
| `wal_keep_size` | 1-4GB | Prevents WAL recycling before replicas consume it |
| `max_wal_senders` | 2x replica count | One sender per replica + headroom |
| `checkpoint_completion_target` | 0.9 | Spread checkpoint I/O over time |
| `random_page_cost` | 1.1 | Assumes SSD storage (use 4.0 for spinning disks) |
| `wal_buffers` | 16MB | WAL write buffer (default 16MB is good) |

## Scaling Replicas

With this architecture, scaling is one command:

```bash
# Scale to 5 replicas
docker compose up -d --scale pg_replica=5

# Scale to 10 replicas
docker compose up -d --scale pg_replica=10

# Scale back down
docker compose up -d --scale pg_replica=2
```

HAProxy auto-discovers the new replicas via Docker DNS. No restart needed. No config changes.

Each new replica:
1. Runs `pg_basebackup` to copy the primary's data directory (takes a few seconds to minutes
   depending on database size)
2. Starts streaming WAL from the primary
3. Begins accepting read-only queries
4. Gets discovered by HAProxy within 5 seconds

## Replication Slots vs. `wal_keep_size`

There are two strategies to ensure replicas don't miss WAL:

**Replication Slots** (per-replica):
- Primary tracks exactly where each replica is in the WAL stream
- Never recycles WAL until that replica has consumed it
- Risk: if a replica dies and never comes back, WAL accumulates forever and fills the disk
- Best for: fixed, known replicas that you monitor

**`wal_keep_size`** (global):
- Primary keeps the last N bytes of WAL regardless of who's reading it
- If a replica falls behind by more than `wal_keep_size`, it needs a full re-sync
- Replicas are disposable -- scale up/down freely
- Best for: dynamic scaling, ephemeral replicas, Kubernetes

This setup uses `wal_keep_size` because it's simpler and lets you scale freely. In production,
set it to 2-4x your WAL generation rate per hour.

## Replication Lag

The delay between primary writing data and the replica having it. Monitor it:

```sql
-- On the primary: see all replicas and their lag
SELECT
    client_addr,
    state,
    replay_lag,
    (sent_lsn - replay_lsn) AS byte_lag
FROM pg_stat_replication;
```

Typical lag: **< 1ms** on the same network, **10-100ms** cross-region.

**What to do about it:**
- For writes followed by immediate reads of the same data, read from the primary:
  ```typescript
  await db.insert(users).values({...});
  // Force this read to go to primary, not replica
  const user = await db.$primary.select().from(users).where(...);
  ```
- For analytics, dashboards, search -- replicas are perfect, a few ms lag doesn't matter.
- For cross-region replicas, accept that lag exists and design your UX around it.

## How The Real World Does It

### Cloud Managed (the easy path)

| Provider | Service | What it does |
|---|---|---|
| AWS | RDS Read Replicas | Click "Create Read Replica" -- handles everything |
| GCP | Cloud SQL Replicas | Same -- managed replication, auto-failover |
| Azure | Flexible Server | Built-in read replicas with zone redundancy |
| Supabase | Read Replicas | One click, built on top of Postgres physical replication |
| Neon | Read Replicas | Serverless Postgres with compute-level replicas |

These all use the same underlying mechanism (WAL streaming) but handle the ops for you: monitoring,
failover, backups, scaling. You pay a premium but save engineering time.

### Self-Managed (what we built here)

For teams that need control, cost optimization, or run on bare metal / private cloud:

1. **Patroni** -- The industry-standard HA toolkit for Postgres. Manages leader election, automatic
   failover, and replica management. Uses etcd/Consul/ZooKeeper for consensus.
   ```
   Patroni + etcd → manages → Primary + N Replicas
   HAProxy → routes traffic based on Patroni's leader/replica state
   ```

2. **Citus** -- Distributes data across multiple Postgres nodes (sharding + replication).
   For when a single primary can't handle the write load either.

3. **Kubernetes + CloudNativePG** -- The operator manages Postgres clusters declaratively:
   ```yaml
   apiVersion: postgresql.cnpg.io/v1
   kind: Cluster
   metadata:
     name: myapp-db
   spec:
     instances: 5        # 1 primary + 4 replicas, auto-managed
     storage:
       size: 100Gi
   ```

### The Evolution Path

Most teams follow this progression:

```
Single Postgres instance
        │
        │  Reads are slow, primary is overloaded
        ▼
Primary + 1-2 Read Replicas (manual setup, like this repo)
        │
        │  Need HA, auto-failover
        ▼
Patroni + HAProxy + PgBouncer (self-managed HA cluster)
        │
        │  Ops burden too high, or scaling further
        ▼
Cloud Managed (RDS/Cloud SQL) or Kubernetes (CloudNativePG)
        │
        │  Write bottleneck, multi-region
        ▼
Citus / Sharding / Multi-region replicas
```

## Monitoring Checklist

For any production replica setup, monitor:

- **Replication lag** (`pg_stat_replication.replay_lag`) -- alert if > 30s
- **WAL disk usage** (`pg_wal_lsn_diff()`) -- alert if growing unboundedly
- **Connection count** (`pg_stat_activity`) -- alert if near `max_connections`
- **PgBouncer pool saturation** (`SHOW POOLS`) -- alert if `cl_waiting > 0`
- **HAProxy backend health** (stats dashboard) -- alert if any replica is DOWN
- **Replica recovery status** (`pg_is_in_recovery()`) -- should always be `true`

## Files in This Repo

| File | Purpose |
|---|---|
| `compose.yml` | Full stack: Primary + N replicas + HAProxy + 2x PgBouncer |
| `init-primary.sh` | First-boot script for primary (creates replication user) |
| `replica-entrypoint.sh` | Replica bootstrap (base backup + start streaming) |
| `haproxy.cfg` | Load balancer config with auto-discovery and stats |
| `db.ts` | Application connection setup (Drizzle ORM + read/write split) |
| `schema/` | Drizzle schema definitions |
| `drizzle.config.ts` | Migration config (always points to primary) |

## Quick Start

```bash
# Start everything (primary + 3 replicas + HAProxy + PgBouncer)
docker compose up -d

# Scale to 5 replicas
docker compose up -d --scale pg_replica=5

# Watch replication status
psql postgresql://replicator_admin:secret@localhost:5433/myapp \
  -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication;"

# HAProxy dashboard
open http://localhost:8404/stats

# Run your app
bun run index.ts
```

## Connection Strings

| What | URL | Port |
|---|---|---|
| Primary (direct) | `postgresql://replicator_admin:secret@localhost:5433/myapp` | 5433 |
| Primary (pooled, use this) | `postgresql://replicator_admin:secret@localhost:6432/myapp` | 6432 |
| Replicas via HAProxy (direct) | `postgresql://replicator_admin:secret@localhost:5430/myapp` | 5430 |
| Replicas (pooled, use this) | `postgresql://replicator_admin:secret@localhost:6433/myapp` | 6433 |
| HAProxy Stats | `http://localhost:8404/stats` | 8404 |
