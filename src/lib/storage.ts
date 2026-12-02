import fs from "node:fs";
import { Prisma } from "@prisma/client";
import { writeFileAtomic } from "./data-dir";
import { getPrisma, hasDatabase, withDbRetry } from "./prisma";

export function readJsonFile<S>(file: string, normalize: (value: Partial<S>) => S): S {
  try {
    return normalize(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return normalize({});
    throw err;
  }
}

export function readRawJsonFile<S>(file: string): Partial<S> | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as Partial<S>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Read legacy state from `examprep_state` (if it exists) or local file fallback. */
export async function readLegacyState<S>(key: string, file?: string): Promise<Partial<S> | null> {
  if (hasDatabase()) {
    try {
      const row = await withDbRetry((prisma) => prisma.legacyState.findUnique({ where: { key } }));
      if (row?.value && typeof row.value === "object") {
        return row.value as Partial<S>;
      }
    } catch (err) {
      // Ignore missing table errors (P2021) if the database was created fresh via Prisma.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2021")) {
        throw err;
      }
    }
  }
  if (file && !process.env.VERCEL) {
    return readRawJsonFile<S>(file);
  }
  return null;
}

/** Local JSON file store used only when no PostgreSQL DATABASE_URL is configured. */
export function fileStateStore<S>(file: string, normalize: (value: Partial<S>) => S) {
  function assertWritable() {
    if (process.env.VERCEL) {
      throw new Error("DATABASE_URL is not configured. Vercel serverless deployments require PostgreSQL.");
    }
  }

  return {
    async read(): Promise<S> {
      return readJsonFile(file, normalize);
    },
    async update<T>(fn: (state: S) => T) {
      assertWritable();
      const state = readJsonFile(file, normalize);
      const result = fn(state);
      writeFileAtomic(file, JSON.stringify(state));
      return { state, result };
    },
  };
}
