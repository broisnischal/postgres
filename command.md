leep 15 && echo "=== Primary sees all 5 replicas ===" && psql "postgresql://replicator_admin:secret@localhost:5433/myapp" -c "SELECT client_addr, state, replay_lag FROM pg_stat_replication;" && echo "" && echo "=== HAProxy now routes across all 5 ===" && for i in 1 2 3 4 5 6 7 8 9 10; do psql "postgresql://replicator_admin:secret@localhost:5430/myapp" -t -c "SELECT 'query #$i → ' || inet_server_addr();"; done

command later to understand and use for

-- what is this

On this small Docker setup with 1000 rows that fit entirely in memory, the primary is slightly faster (~28k vs ~26k ops/sec) because the replica path has two extra network hops:
Primary only: App → PgBouncer → Primary (2 hops)Replicas: App → PgBouncer → HAProxy → Replica (3 hops)
In production with a large dataset, real disk I/O, and the primary also handling writes, the replicas win big because:
The primary is free to focus on writes
5 replicas = 5x the read CPU/RAM/disk bandwidth
The extra hop latency (~1ms) becomes negligible compared to query time (10-100ms+)
Test 4 (Mixed) is the real-world scenario
When reads and writes run simultaneously, you can see the benefit -- the primary handles writes at 1,844 ops/sec while replicas serve reads at 16,380 ops/sec independently. Without replicas, the primary would have to serve both, and throughput would tank.
Test 5: Distribution is even
All 5 replicas got 15-25% of connections -- HAProxy's leastconn is working.
Test 6: Replication lag is ~2ms
All 5 replicas are streaming with 0 byte lag and ~2ms replay lag. That means data written to the primary is readable on replicas within 2 milliseconds.
The 6 tests in load.ts
Test What it measures
1 Pure read throughput on replicas (via PgBouncer + HAProxy)
2 Pure read throughput on primary (baseline comparison)
3 Write throughput on primary (via PgBouncer)
4 Mixed workload -- reads on replicas + writes on primary at the same time
5 Connection distribution across replicas (is HAProxy balancing evenly?)
6 Replication lag per replica (how far behind is each one?)
