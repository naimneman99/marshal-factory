import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { errorDetail } from "../lib/error-detail";
import * as schema from "./schema";

const globalForPool = globalThis as unknown as { __pgPool?: Pool };

function createPool() {
  const pool = new Pool({
    // Neon URLs say sslmode=require; verify-full keeps today's checks and skips pg's warning.
    connectionString: process.env.DATABASE_URL!.replace(
      "sslmode=require",
      "sslmode=verify-full",
    ),
    max: 5,
    // Neon drops a socket idle for a few minutes and the read then times out; keepAlive holds a
    // used one open and the pool closes an unused one well before that.
    keepAlive: true,
    idleTimeoutMillis: 60_000,
  });
  // One JSON line, not the pg Client that console.error would print across a hundred lines.
  const logError = (error: Error) =>
    console.log(JSON.stringify({ at: new Date().toISOString(), event: "db:pool-error", ...errorDetail(error) }));
  pool.on("error", logError);
  // pg listens for errors only on idle clients: a socket that dies under a checked-out one, such as a
  // transaction's after the machine slept, would emit an unhandled error and end the process.
  pool.on("connect", (client) => client.on("error", logError));
  return pool;
}

// Reused across dev hot reloads so each reload doesn't leak a pool.
const pool = (globalForPool.__pgPool ??= createPool());

export const db = drizzle(pool, { schema });
