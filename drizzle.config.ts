import { defineConfig } from "drizzle-kit";

export default defineConfig({
    out: "./drizzle",
    dialect: "postgresql",
    schema: "./schema/index.ts",
    dbCredentials: {
        url: "postgresql://replicator_admin:secret@localhost:5433/myapp",
    },
    migrations: {
        prefix: "timestamp",
        table: "__drizzle_migrations__",
        schema: "public",
    },

    breakpoints: true,
    strict: true,
    verbose: true,
});
