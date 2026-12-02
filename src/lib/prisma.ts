import { PrismaClient } from "@prisma/client";

export function getDatabaseUrl(): string | undefined {
  return (
    process.env.DATABASE_URL_POOLED ||
    process.env.DATABASE_URL ||
    process.env.POSTGRES_URL ||
    process.env.PRISMA_DATABASE_URL ||
    undefined
  );
}

export const hasDatabase = () => !!getDatabaseUrl();

const globalForPrisma = globalThis as unknown as {
  __prisma?: PrismaClient;
};

/**
 * Shared PrismaClient singleton.
 * Reused across warm serverless invocations on Vercel and Next.js dev reloads.
 */
export function getPrisma(): PrismaClient {
  const url = getDatabaseUrl();
  if (!url) {
    throw new Error("Database URL is not configured. Set DATABASE_URL (or DATABASE_URL_POOLED) in environment variables.");
  }
  if (!globalForPrisma.__prisma) {
    globalForPrisma.__prisma = new PrismaClient({
      datasources: { db: { url } },
      log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
    });
  }
  return globalForPrisma.__prisma;
}
