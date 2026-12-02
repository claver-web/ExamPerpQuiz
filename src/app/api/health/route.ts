import { hasDatabase, withDbRetry } from "@/lib/prisma";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  if (!hasDatabase()) {
    if (process.env.VERCEL) {
      return Response.json({ ok: false, error: "DATABASE_URL is not configured" }, { status: 503 });
    }
    return Response.json({ ok: true, database: "local", timestamp: new Date().toISOString() });
  }
  try {
    await withDbRetry((prisma) => prisma.$queryRaw`SELECT 1`);
    return Response.json({ ok: true, database: "prisma", timestamp: new Date().toISOString() });
  } catch (err) {
    return Response.json(
      { ok: false, database: "prisma", error: err instanceof Error ? err.message : "Database unreachable" },
      { status: 503 },
    );
  }
}
