import { drizzle } from "drizzle-orm/node-postgres";
import { withReplicas } from "drizzle-orm/pg-core";
import { Pool } from "pg";

function makeDbLogger(label: string) {
    return {
        logQuery(query: string, params: unknown[]) {
            console.log(`[${label}] ${query}`, params);
        }
    };
}

// Writes → PgBouncer (transaction pooling) → Primary
export const primary = new Pool({
    connectionString: "postgresql://replicator_admin:secret@localhost:6432/myapp",
    max: 20,
});

// Reads → PgBouncer (transaction pooling) → HAProxy (leastconn) → Replicas
export const replica = new Pool({
    connectionString: "postgresql://replicator_admin:secret@localhost:6433/myapp",
    max: 40,
});

replica.on("connect", async (client) => {
    const res = await client.query("SELECT inet_server_addr() AS ip");
    console.log(`[REPLICA] connection routed to → ${res.rows[0].ip}`);
});

const primaryDb = drizzle(primary, { logger: makeDbLogger("PRIMARY") });
const replicaDb = drizzle(replica, { logger: makeDbLogger("REPLICA") });

export const db = withReplicas(primaryDb, [replicaDb]);
