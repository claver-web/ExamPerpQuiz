import fs from "node:fs";
import postgres from "postgres";
import { writeFileAtomic } from "./data-dir";

const pool = globalThis as typeof globalThis & {
  __quizSql?: ReturnType<typeof postgres>;
  __quizSchema?: Promise<unknown>;
};

async function database() {
  const url = process.env.DATABASE_URL_POOLED || process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) return null;
  const sql = pool.__quizSql ??= postgres(url, { max: 5, prepare: false, connect_timeout: 10, idle_timeout: 20 });
  await (pool.__quizSchema ??= sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(1606912381)`;
    await tx`CREATE TABLE IF NOT EXISTS examprep_state (key text PRIMARY KEY, value jsonb NOT NULL)`;
  }).catch((err) => {
    delete pool.__quizSchema;
    throw err;
  }));
  return sql;
}

/** Seed missing rows from legacy files, preserving data from before PostgreSQL was configured. */
export function stateStore<S>(key: string, file: string, normalize: (value: Partial<S>) => S) {
  function initial(): S {
    try {
      return normalize(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return normalize({});
      throw err;
    }
  }

  async function read(): Promise<S> {
    const sql = await database();
    if (!sql) return initial();
    const [row] = await sql`SELECT value FROM examprep_state WHERE key = ${key}`;
    if (row) return normalize(row.value);
    await sql`INSERT INTO examprep_state (key, value) VALUES (${key}, ${JSON.stringify(initial())}::text::jsonb) ON CONFLICT DO NOTHING`;
    const [saved] = await sql`SELECT value FROM examprep_state WHERE key = ${key}`;
    return normalize(saved.value);
  }

  async function update<T>(fn: (state: S) => T) {
    const sql = await database();
    if (!sql) {
      const state = initial();
      const result = fn(state);
      writeFileAtomic(file, JSON.stringify(state));
      return { state, result };
    }
    return sql.begin(async (tx) => {
      let [row] = await tx`SELECT value FROM examprep_state WHERE key = ${key} FOR UPDATE`;
      if (!row) {
        await tx`INSERT INTO examprep_state (key, value) VALUES (${key}, ${JSON.stringify(initial())}::text::jsonb) ON CONFLICT DO NOTHING`;
        [row] = await tx`SELECT value FROM examprep_state WHERE key = ${key} FOR UPDATE`;
      }
      const state = normalize(row.value);
      const result = fn(state);
      await tx`UPDATE examprep_state SET value = ${JSON.stringify(state)}::text::jsonb WHERE key = ${key}`;
      return { state, result };
    });
  }
  return { read, update };
}
