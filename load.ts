import { Pool } from "pg";

const PRIMARY_URL = "postgresql://replicator_admin:secret@localhost:6432/myapp";
const REPLICA_URL = "postgresql://replicator_admin:secret@localhost:6433/myapp";
const HAPROXY_URL = "postgresql://replicator_admin:secret@localhost:5430/myapp";
const DIRECT_PRIMARY_URL = "postgresql://replicator_admin:secret@localhost:5433/myapp";

const POOL_SIZE = 40;

// ── Helpers ─────────────────────────────────────────────────────────

function percentile(sorted: number[], p: number): number {
    const idx = Math.ceil((p / 100) * sorted.length) - 1;
    return sorted[Math.max(0, idx)] || 0;
}

function formatStats(latencies: number[], durationMs: number) {
    const sorted = [...latencies].sort((a, b) => a - b);
    const ops = latencies.length;
    const opsPerSec = Math.round(ops / (durationMs / 1000));
    return {
        total: ops.toLocaleString(),
        "ops/sec": opsPerSec.toLocaleString(),
        "time (s)": (durationMs / 1000).toFixed(2),
        "avg (ms)": +(sorted.reduce((a, b) => a + b, 0) / ops).toFixed(2),
        "p50 (ms)": +percentile(sorted, 50).toFixed(2),
        "p95 (ms)": +percentile(sorted, 95).toFixed(2),
        "p99 (ms)": +percentile(sorted, 99).toFixed(2),
        "max (ms)": +(sorted[sorted.length - 1] || 0).toFixed(2),
    };
}

// Run exactly N operations at given concurrency, returns [latencies, wallTimeMs]
async function runFixed(
    pool: Pool,
    query: string,
    params: () => any[],
    total: number,
    concurrency: number,
    onProgress?: (done: number) => void,
): Promise<[number[], number]> {
    const latencies: number[] = [];
    let dispatched = 0;
    let completed = 0;
    let running = 0;
    const wallStart = performance.now();

    return new Promise((resolve) => {
        function launch() {
            if (completed >= total && running === 0) {
                return resolve([latencies, performance.now() - wallStart]);
            }
            while (running < concurrency && dispatched < total) {
                dispatched++;
                running++;
                const start = performance.now();
                pool.query(query, params())
                    .then(() => {
                        latencies.push(performance.now() - start);
                        completed++;
                        running--;
                        if (onProgress && completed % 50000 === 0) onProgress(completed);
                        launch();
                    })
                    .catch(() => {
                        latencies.push(performance.now() - start);
                        completed++;
                        running--;
                        launch();
                    });
            }
        }
        launch();
    });
}

// Run for a fixed duration
async function runTimed(
    pool: Pool,
    query: string,
    params: () => any[],
    concurrency: number,
    durationSec: number,
): Promise<[number[], number]> {
    const latencies: number[] = [];
    const end = Date.now() + durationSec * 1000;
    let running = 0;
    const wallStart = performance.now();

    return new Promise((resolve) => {
        function launch() {
            if (Date.now() >= end && running === 0) {
                return resolve([latencies, performance.now() - wallStart]);
            }
            while (running < concurrency && Date.now() < end) {
                running++;
                const start = performance.now();
                pool.query(query, params())
                    .then(() => {
                        latencies.push(performance.now() - start);
                        running--;
                        launch();
                    })
                    .catch(() => {
                        latencies.push(performance.now() - start);
                        running--;
                        launch();
                    });
            }
        }
        launch();
    });
}

function progress(label: string) {
    return (done: number) => process.stdout.write(`\r    ${label}: ${done.toLocaleString()} done...`);
}

function bar(pct: number, width = 30): string {
    const filled = Math.round(width * pct);
    return "[" + "#".repeat(filled) + "-".repeat(width - filled) + "]";
}

// ── Setup ───────────────────────────────────────────────────────────

console.log("\n" + "=".repeat(70));
console.log("  PostgreSQL Read Replica Benchmark — Fixed Volume Simulation");
console.log("=".repeat(70));

const setupPool = new Pool({ connectionString: DIRECT_PRIMARY_URL, max: 5 });
await setupPool.query(`
    CREATE TABLE IF NOT EXISTS bench (
        id SERIAL PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT now()
    )
`);
const existing = await setupPool.query("SELECT count(*)::int AS c FROM bench");
if (existing.rows[0].c < 10000) {
    console.log("  Seeding 10,000 rows for read queries...");
    for (let batch = 0; batch < 10; batch++) {
        const values = Array.from({ length: 1000 }, (_, i) => `('seed-${batch * 1000 + i}')`).join(",");
        await setupPool.query(`INSERT INTO bench (payload) VALUES ${values}`);
    }
}
const rowCount = (await setupPool.query("SELECT count(*)::int AS c FROM bench")).rows[0].c;
console.log(`  Rows in bench table: ${rowCount.toLocaleString()}`);

const repStatus = await setupPool.query("SELECT count(*)::int AS c FROM pg_stat_replication WHERE state = 'streaming'");
console.log(`  Active replicas: ${repStatus.rows[0].c}`);
console.log(`  Pool size: ${POOL_SIZE}`);
console.log("=".repeat(70));

await setupPool.end();

// =====================================================================
// TEST 1: 100,000 WRITES
// =====================================================================

console.log("\n" + "-".repeat(70));
console.log("  Test 1: 100,000 WRITES → Primary (via PgBouncer)");
console.log("-".repeat(70));

const writePool = new Pool({ connectionString: PRIMARY_URL, max: POOL_SIZE });
const [writeLats, writeWall] = await runFixed(
    writePool,
    "INSERT INTO bench (payload) VALUES ($1)",
    () => [`w-${Date.now()}-${Math.random().toString(36).slice(2)}`],
    100_000,
    50,
    progress("Writes"),
);
console.log("");
console.table(formatStats(writeLats, writeWall));
await writePool.end();

// Wait a moment for replicas to catch up
await new Promise((r) => setTimeout(r, 2000));

// =====================================================================
// TEST 2: 500,000 READS on REPLICAS
// =====================================================================

console.log("\n" + "-".repeat(70));
console.log("  Test 2: 500,000 READS → Replicas (via PgBouncer → HAProxy)");
console.log("-".repeat(70));

const replicaPool = new Pool({ connectionString: REPLICA_URL, max: POOL_SIZE });
const maxId = rowCount + 100_000;
const [readReplicaLats, readReplicaWall] = await runFixed(
    replicaPool,
    "SELECT * FROM bench WHERE id = $1",
    () => [Math.floor(Math.random() * maxId) + 1],
    500_000,
    100,
    progress("Reads (replicas)"),
);
console.log("");
console.table(formatStats(readReplicaLats, readReplicaWall));
await replicaPool.end();

// =====================================================================
// TEST 3: 500,000 READS on PRIMARY ONLY (comparison)
// =====================================================================

console.log("\n" + "-".repeat(70));
console.log("  Test 3: 500,000 READS → Primary only (no replicas, baseline)");
console.log("-".repeat(70));

const primaryReadPool = new Pool({ connectionString: PRIMARY_URL, max: POOL_SIZE });
const [readPrimaryLats, readPrimaryWall] = await runFixed(
    primaryReadPool,
    "SELECT * FROM bench WHERE id = $1",
    () => [Math.floor(Math.random() * maxId) + 1],
    500_000,
    100,
    progress("Reads (primary)"),
);
console.log("");
console.table(formatStats(readPrimaryLats, readPrimaryWall));
await primaryReadPool.end();

// =====================================================================
// TEST 4: SIMULTANEOUS — 100k writes + 500k reads AT THE SAME TIME
// =====================================================================

console.log("\n" + "-".repeat(70));
console.log("  Test 4: SIMULTANEOUS — 100k writes + 500k reads (the real test)");
console.log("          Writes → Primary | Reads → Replicas");
console.log("-".repeat(70));

const simWritePool = new Pool({ connectionString: PRIMARY_URL, max: 20 });
const simReadPool = new Pool({ connectionString: REPLICA_URL, max: POOL_SIZE });

const simStart = performance.now();
const [simResults] = await Promise.all([
    Promise.all([
        runFixed(
            simWritePool,
            "INSERT INTO bench (payload) VALUES ($1)",
            () => [`sim-${Date.now()}-${Math.random().toString(36).slice(2)}`],
            100_000,
            30,
            progress("Writes"),
        ),
        runFixed(
            simReadPool,
            "SELECT * FROM bench WHERE id = $1",
            () => [Math.floor(Math.random() * maxId) + 1],
            500_000,
            100,
            progress("Reads"),
        ),
    ]),
]);
const simWall = performance.now() - simStart;

const [simWriteResult, simReadResult] = simResults as unknown as [[number[], number], [number[], number]];
const [simWriteLats, simWriteWallInner] = simWriteResult;
const [simReadLats, simReadWallInner] = simReadResult;

console.log("\n\n  Writes (100k → Primary):");
console.table(formatStats(simWriteLats, simWriteWallInner));
console.log("  Reads (500k → Replicas):");
console.table(formatStats(simReadLats, simReadWallInner));
console.log(`  Total wall time: ${(simWall / 1000).toFixed(2)}s for 600k operations`);

await simWritePool.end();
await simReadPool.end();

// =====================================================================
// TEST 5: SIMULTANEOUS — 100k writes + 500k reads ALL ON PRIMARY
// =====================================================================

console.log("\n" + "-".repeat(70));
console.log("  Test 5: SIMULTANEOUS — 100k writes + 500k reads ALL ON PRIMARY");
console.log("          (What happens without replicas — the bottleneck test)");
console.log("-".repeat(70));

const soloWritePool = new Pool({ connectionString: PRIMARY_URL, max: 20 });
const soloReadPool = new Pool({ connectionString: PRIMARY_URL, max: POOL_SIZE });

const soloStart = performance.now();
const [soloResults] = await Promise.all([
    Promise.all([
        runFixed(
            soloWritePool,
            "INSERT INTO bench (payload) VALUES ($1)",
            () => [`solo-${Date.now()}-${Math.random().toString(36).slice(2)}`],
            100_000,
            30,
            progress("Writes"),
        ),
        runFixed(
            soloReadPool,
            "SELECT * FROM bench WHERE id = $1",
            () => [Math.floor(Math.random() * maxId) + 1],
            500_000,
            100,
            progress("Reads"),
        ),
    ]),
]);
const soloWall = performance.now() - soloStart;

const [soloWriteResult, soloReadResult] = soloResults as unknown as [[number[], number], [number[], number]];
const [soloWriteLats, soloWriteWallInner] = soloWriteResult;
const [soloReadLats, soloReadWallInner] = soloReadResult;

console.log("\n\n  Writes (100k → Primary):");
console.table(formatStats(soloWriteLats, soloWriteWallInner));
console.log("  Reads (500k → Primary):");
console.table(formatStats(soloReadLats, soloReadWallInner));
console.log(`  Total wall time: ${(soloWall / 1000).toFixed(2)}s for 600k operations`);

await soloWritePool.end();
await soloReadPool.end();

// =====================================================================
// TEST 6: Replica distribution + replication lag
// =====================================================================

console.log("\n" + "-".repeat(70));
console.log("  Test 6: Replica distribution & replication lag");
console.log("-".repeat(70));

const distPool = new Pool({ connectionString: HAPROXY_URL, max: 20 });
const ipCounts: Record<string, number> = {};
const distPromises = Array.from({ length: 20 }, async () => {
    const client = await distPool.connect();
    const res = await client.query("SELECT inet_server_addr() AS ip");
    ipCounts[res.rows[0].ip] = (ipCounts[res.rows[0].ip] || 0) + 1;
    client.release();
});
await Promise.all(distPromises);
console.log("\n  Connection distribution:");
console.table(
    Object.entries(ipCounts)
        .sort(([, a], [, b]) => b - a)
        .map(([ip, n]) => ({ replica: ip, connections: n, share: `${((n / 20) * 100).toFixed(0)}%` }))
);

const lagPool = new Pool({ connectionString: DIRECT_PRIMARY_URL, max: 2 });
const lagResult = await lagPool.query(`
    SELECT client_addr AS replica, state,
           COALESCE(replay_lag::text, '0') AS replay_lag,
           COALESCE((sent_lsn - replay_lsn)::text, '0') AS byte_lag
    FROM pg_stat_replication ORDER BY client_addr
`);
console.log("  Replication lag:");
console.table(lagResult.rows);
await distPool.end();
await lagPool.end();

// =====================================================================
// FINAL SUMMARY
// =====================================================================

const t4ReadOps = Math.round(500_000 / (simReadWallInner / 1000));
const t5ReadOps = Math.round(500_000 / (soloReadWallInner / 1000));
const t4WriteOps = Math.round(100_000 / (simWriteWallInner / 1000));
const t5WriteOps = Math.round(100_000 / (soloWriteWallInner / 1000));

const readSpeedup = ((t4ReadOps - t5ReadOps) / t5ReadOps * 100).toFixed(0);
const writeSpeedup = ((t4WriteOps - t5WriteOps) / t5WriteOps * 100).toFixed(0);

console.log("\n" + "=".repeat(70));
console.log("  FINAL COMPARISON: With Replicas vs Without");
console.log("=".repeat(70));
console.log("");
console.log("                     With Replicas      Primary Only       Diff");
console.log("  " + "-".repeat(64));
console.log(`  Read ops/sec       ${t4ReadOps.toLocaleString().padEnd(20)}${t5ReadOps.toLocaleString().padEnd(19)}${readSpeedup}%`);
console.log(`  Write ops/sec      ${t4WriteOps.toLocaleString().padEnd(20)}${t5WriteOps.toLocaleString().padEnd(19)}${writeSpeedup}%`);
console.log(`  Total wall time    ${(simWall / 1000).toFixed(2).padEnd(20)}${(soloWall / 1000).toFixed(2).padEnd(19)}s`);
console.log(`  Read p99 latency   ${formatStats(simReadLats, simReadWallInner)["p99 (ms)"].toString().padEnd(20)}${formatStats(soloReadLats, soloReadWallInner)["p99 (ms)"].toString().padEnd(19)}ms`);
console.log(`  Write p99 latency  ${formatStats(simWriteLats, simWriteWallInner)["p99 (ms)"].toString().padEnd(20)}${formatStats(soloWriteLats, soloWriteWallInner)["p99 (ms)"].toString().padEnd(19)}ms`);
console.log("");
console.log(`  ${bar(t4ReadOps / Math.max(t4ReadOps, t5ReadOps))} Replica reads`);
console.log(`  ${bar(t5ReadOps / Math.max(t4ReadOps, t5ReadOps))} Primary reads`);
console.log("");
console.log("=".repeat(70));
console.log("  HAProxy dashboard:  http://localhost:8404/stats");
console.log("=".repeat(70));

process.exit(0);
