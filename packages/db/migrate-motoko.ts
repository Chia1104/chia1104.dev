import { migrate } from "@chia1104/motoko-store-postgres";
import { Pool } from "pg";

import config from "./drizzle.config.ts";

/** Motoko ships the migrations of its own `motoko` schema, which `db:migrate` runs after ours. */
const pool = new Pool({ connectionString: config.dbCredentials.url });
try {
  const { applied } = await migrate(pool);
  console.log(
    applied.length > 0
      ? `Motoko schema: applied ${applied.join(", ")}`
      : "Motoko schema: up to date"
  );
} finally {
  await pool.end();
}
