import { Prisma, PrismaClient } from "@prisma/client";

function formatPrismaUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (!u.searchParams.has("connect_timeout")) u.searchParams.set("connect_timeout", "30");
    if (!u.searchParams.has("pool_timeout")) u.searchParams.set("pool_timeout", "30");
    if ((u.hostname.startsWith("pooled.") || u.hostname.includes("-pooler.")) && !u.searchParams.has("pgbouncer")) {
      u.searchParams.set("pgbouncer", "true");
    }
    return u.toString();
  } catch {
    return raw;
  }
}

function candidateUrls(): string[] {
  const raw = [
    process.env.DATABASE_URL_POOLED,
    process.env.DATABASE_URL,
    process.env.POSTGRES_URL,
    process.env.PRISMA_DATABASE_URL,
  ].filter((v): v is string => !!v && v.trim().length > 0);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const r of raw) {
    const formatted = formatPrismaUrl(r);
    if (!seen.has(formatted)) {
      seen.add(formatted);
      out.push(formatted);
    }
  }
  return out;
}

export function getDatabaseUrl(): string | undefined {
  return candidateUrls()[0];
}

export const hasDatabase = () => candidateUrls().length > 0;

const globalForPrisma = globalThis as unknown as {
  __prisma?: PrismaClient;
  __prismaUrlIndex?: number;
};

function makeClient(url: string): PrismaClient {
  return new PrismaClient({
    datasources: { db: { url } },
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

/**
 * Shared PrismaClient singleton.
 * Reused across warm serverless invocations on Vercel and Next.js dev reloads.
 */
export function getPrisma(): PrismaClient {
  const urls = candidateUrls();
  if (urls.length === 0) {
    throw new Error("Database URL is not configured. Set DATABASE_URL (or DATABASE_URL_POOLED) in environment variables.");
  }
  const idx = Math.min(globalForPrisma.__prismaUrlIndex ?? 0, urls.length - 1);
  if (!globalForPrisma.__prisma) {
    globalForPrisma.__prismaUrlIndex = idx;
    globalForPrisma.__prisma = makeClient(urls[idx]);
  }
  return globalForPrisma.__prisma;
}

function isTransientDbError(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  if (err instanceof Prisma.PrismaClientKnownRequestError && ["P1001", "P1002", "P1008", "P1017"].includes(err.code)) {
    return true;
  }
  const msg = err instanceof Error ? err.message : "";
  return /Can't reach database server|Connection terminated|ECONNRESET|ETIMEDOUT/i.test(msg);
}

/**
 * Retry transient connection/wake-up errors (common on serverless Postgres) and fail over to
 * `DATABASE_URL` if `DATABASE_URL_POOLED` is unreachable.
 */
export async function withDbRetry<T>(fn: (prisma: PrismaClient) => Promise<T>): Promise<T> {
  const urls = candidateUrls();
  let lastErr: unknown;
  for (let attempt = 0; attempt < Math.max(2, urls.length + 1); attempt++) {
    const prisma = getPrisma();
    try {
      return await fn(prisma);
    } catch (err) {
      if (!isTransientDbError(err)) throw err;
      lastErr = err;
      const curIdx = globalForPrisma.__prismaUrlIndex ?? 0;
      if (urls.length > 1) {
        const nextIdx = (curIdx + 1) % urls.length;
        await globalForPrisma.__prisma?.$disconnect().catch(() => {});
        globalForPrisma.__prismaUrlIndex = nextIdx;
        globalForPrisma.__prisma = makeClient(urls[nextIdx]);
      }
      await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}
