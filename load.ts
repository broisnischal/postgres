import { db, replica } from "./db";
import { users } from "./schema";
import { Client } from "pg";

// ─── Demo 1: Writes go to PRIMARY, reads go to REPLICA ─────────────
console.log("\n=== INSERT on PRIMARY ===");
const uuid = crypto.randomUUID();
await db.insert(users).values({
    name: uuid,
    email: `${uuid}@test.com`,
    password: "password",
}).returning();

console.log("\n=== SELECT on REPLICA (via HAProxy) ===");
const data = await db.select().from(users);
console.log(`Got ${data.length} users from replica`);

// ─── Demo 2: Prove HAProxy round-robins across replicas ────────────
// The Pool reuses connections, so you see the same IP.
// To see distribution, we open fresh connections each time.
console.log("\n=== Opening 6 fresh connections through HAProxy ===");
console.log("    (each new TCP connection gets routed to the next replica)\n");

for (let i = 1; i <= 6; i++) {
    const client = new Client({
        connectionString: "postgresql://replicator_admin:secret@localhost:5430/myapp",
    });
    await client.connect();
    const res = await client.query("SELECT inet_server_addr() AS ip");
    console.log(`  Connection #${i} → replica ${res.rows[0].ip}`);
    await client.end();
}

// ─── Demo 3: Pool connections also distribute (with enough of them) ─
console.log("\n=== Pool with max=6 connections shows distribution ===\n");

const counts: Record<string, number> = {};
const promises = Array.from({ length: 6 }, async (_, i) => {
    const client = await replica.connect();
    const res = await client.query("SELECT inet_server_addr() AS ip");
    const ip = res.rows[0].ip;
    counts[ip] = (counts[ip] || 0) + 1;
    client.release();
});
await Promise.all(promises);

for (const [ip, n] of Object.entries(counts)) {
    console.log(`  ${ip}  →  ${n} connections`);
}

console.log("\n=== Done! Open http://localhost:8404/stats to see the HAProxy dashboard ===\n");

process.exit(0);
