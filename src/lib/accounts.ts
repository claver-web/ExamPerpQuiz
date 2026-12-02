import fs from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { DATA_DIR } from "./data-dir";
import { FREE_AI_PER_MONTH, PRICES, PRO_AI_PER_MONTH, PlanLimitError, type PriceId } from "./plans";
import { hasDatabase, withDbRetry } from "./prisma";
import { fileStateStore, readLegacyState } from "./storage";
import { currentUserId } from "./scope";

export interface Account {
  id: string;
  email: string;
  name: string;
  image: string | null;
  createdAt: string;
  /** Pro runs until this date (ISO). Null means Free. */
  proUntil: string | null;
  usage: { month: string; used: number };
}
interface Order {
  id: string;
  userId: string;
  price: PriceId;
  amountPaise: number;
  createdAt: string;
}
interface Payment {
  id: string;
  orderId: string;
  userId: string;
  price: PriceId;
  at: string;
}
interface Store {
  users: Record<string, Account>;
  orders: Record<string, Order>;
  payments: Record<string, Payment>;
}

const FILE = path.join(DATA_DIR, "accounts.json");
const localAccounts = fileStateStore<Store>(FILE, (value) => ({
  users: {},
  orders: {},
  payments: {},
  ...value,
}));

export const safeId = (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
export const userFile = (id: string) => path.join(DATA_DIR, "users", `${safeId(id)}.json`);

const month = () => new Date().toISOString().slice(0, 7);
const ownerEmails = () =>
  (process.env.OWNER_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

type AccountRow = {
  id: string;
  email: string;
  name: string;
  image: string | null;
  createdAt: Date;
  proUntil: Date | null;
  usageMonth: string;
  usageUsed: number;
};

function toAccount(row: AccountRow): Account {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    image: row.image,
    createdAt: row.createdAt.toISOString(),
    proUntil: row.proUntil ? row.proUntil.toISOString() : null,
    usage: { month: row.usageMonth, used: row.usageUsed },
  };
}

const globalMigration = globalThis as typeof globalThis & {
  __accountsMigrated?: Promise<void>;
};

async function ensureLegacyAccountsMigrated(): Promise<void> {
  if (!hasDatabase()) return;
  if (!globalMigration.__accountsMigrated) {
    globalMigration.__accountsMigrated = (async () => {
      const legacy = await readLegacyState<Store>("accounts", FILE);
      if (!legacy) return;
      await withDbRetry(async (prisma) => {
        const users = Object.values(legacy.users ?? {});
        if (users.length > 0) {
          await prisma.account.createMany({
            data: users.map((u) => ({
              id: u.id,
              email: u.email,
              name: u.name,
              image: u.image ?? null,
              createdAt: u.createdAt ? new Date(u.createdAt) : new Date(),
              proUntil: u.proUntil ? new Date(u.proUntil) : null,
              usageMonth: u.usage?.month ?? month(),
              usageUsed: u.usage?.used ?? 0,
            })),
            skipDuplicates: true,
          });
        }
        const userIds = new Set(users.map((u) => u.id));
        const orders = Object.values(legacy.orders ?? {}).filter((o) => userIds.has(o.userId));
        if (orders.length > 0) {
          await prisma.order.createMany({
            data: orders.map((o) => ({
              id: o.id,
              userId: o.userId,
              price: o.price,
              amountPaise: o.amountPaise,
              createdAt: o.createdAt ? new Date(o.createdAt) : new Date(),
            })),
            skipDuplicates: true,
          });
        }
        const orderIds = new Set(orders.map((o) => o.id));
        const payments = Object.values(legacy.payments ?? {}).filter((p) => userIds.has(p.userId) && orderIds.has(p.orderId));
        if (payments.length > 0) {
          await prisma.payment.createMany({
            data: payments.map((p) => ({
              id: p.id,
              orderId: p.orderId,
              userId: p.userId,
              price: p.price,
              at: p.at ? new Date(p.at) : new Date(),
            })),
            skipDuplicates: true,
          });
        }
      });
    })().catch((err) => {
      delete globalMigration.__accountsMigrated;
      throw err;
    });
  }
  await globalMigration.__accountsMigrated;
}

/** Create the account on first sign-in; refresh name and picture afterwards. */
export async function upsertAccount(p: { id: string; email: string; name?: string | null; image?: string | null }): Promise<Account> {
  if (!hasDatabase()) {
    const { result } = await localAccounts.update((s) => {
      const existing = s.users[p.id];
      if (existing) {
        existing.email = p.email || existing.email;
        existing.name = p.name || existing.name;
        existing.image = p.image ?? existing.image;
        return existing;
      }
      const first = Object.keys(s.users).length === 0;
      const acct: Account = {
        id: p.id,
        email: p.email,
        name: p.name || p.email.split("@")[0],
        image: p.image ?? null,
        createdAt: new Date().toISOString(),
        proUntil: null,
        usage: { month: month(), used: 0 },
      };
      s.users[p.id] = acct;
      // Data saved before accounts existed belongs to the first person who signs in.
      const legacy = path.join(DATA_DIR, "db.json");
      if (first && fs.existsSync(legacy) && !fs.existsSync(userFile(p.id))) {
        fs.mkdirSync(path.dirname(userFile(p.id)), { recursive: true });
        fs.renameSync(legacy, userFile(p.id));
      }
      return acct;
    });
    return result;
  }

  await ensureLegacyAccountsMigrated();
  return withDbRetry(async (prisma) => {
    const existing = await prisma.account.findUnique({ where: { id: p.id } });
    if (existing) {
      const updated = await prisma.account.update({
        where: { id: p.id },
        data: {
          email: p.email || existing.email,
          name: p.name || existing.name,
          image: p.image ?? existing.image,
        },
      });
      return toAccount(updated);
    }
    try {
      const created = await prisma.account.create({
        data: {
          id: p.id,
          email: p.email,
          name: p.name || p.email.split("@")[0],
          image: p.image ?? null,
          usageMonth: month(),
          usageUsed: 0,
        },
      });
      return toAccount(created);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        const raceRow = await prisma.account.findUnique({ where: { id: p.id } });
        if (raceRow) return toAccount(raceRow);
      }
      throw err;
    }
  });
}

export async function getAccount(id: string): Promise<Account | null> {
  if (!hasDatabase()) {
    return (await localAccounts.read()).users[id] ?? null;
  }
  await ensureLegacyAccountsMigrated();
  const row = await withDbRetry((prisma) => prisma.account.findUnique({ where: { id } }));
  return row ? toAccount(row) : null;
}

export const isPro = (a: Account): boolean =>
  ownerEmails().includes(a.email.toLowerCase()) || (!!a.proUntil && new Date(a.proUntil).getTime() > Date.now());

export function aiStatus(a: Account) {
  const pro = isPro(a);
  const limit = pro ? PRO_AI_PER_MONTH : FREE_AI_PER_MONTH;
  const used = a.usage.month === month() ? a.usage.used : 0;
  return { pro, limit, used, left: Math.max(0, limit - used) };
}

/** Spend one AI use for the signed-in user, or throw PlanLimitError. */
export async function consumeAi() {
  if (!hasDatabase()) {
    const { result } = await localAccounts.update((s) => {
      const a = s.users[currentUserId()];
      if (!a) throw new Error("Account not found. Sign in again.");
      const st = aiStatus(a);
      if (st.left <= 0) throw new PlanLimitError(st.pro, st.limit);
      a.usage = { month: month(), used: st.used + 1 };
    });
    return result;
  }

  const id = currentUserId();
  await ensureLegacyAccountsMigrated();
  await withDbRetry((prisma) =>
    prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<AccountRow[]>`
        SELECT "id", "email", "name", "image", "createdAt", "proUntil", "usageMonth", "usageUsed"
        FROM "Account" WHERE "id" = ${id} FOR UPDATE
      `;
      const row = rows[0];
      if (!row) throw new Error("Account not found. Sign in again.");
      const st = aiStatus(toAccount(row));
      if (st.left <= 0) throw new PlanLimitError(st.pro, st.limit);
      await tx.account.update({
        where: { id },
        data: { usageMonth: month(), usageUsed: st.used + 1 },
      });
    }),
  );
}

/** True when the signed-in user still has an AI use left (does not spend it). */
export async function canUseAi(): Promise<boolean> {
  const a = await getAccount(currentUserId());
  return !!a && aiStatus(a).left > 0;
}

/* ───────────── billing ledger ───────────── */

export async function recordOrder(o: Omit<Order, "createdAt">) {
  if (!hasDatabase()) {
    const { result } = await localAccounts.update((s) => {
      s.orders[o.id] = { ...o, createdAt: new Date().toISOString() };
    });
    return result;
  }
  await ensureLegacyAccountsMigrated();
  await withDbRetry((prisma) =>
    prisma.order.upsert({
      where: { id: o.id },
      update: {},
      create: {
        id: o.id,
        userId: o.userId,
        price: o.price,
        amountPaise: o.amountPaise,
      },
    }),
  );
}

export async function getOrder(id: string): Promise<Order | null> {
  if (!hasDatabase()) {
    return (await localAccounts.read()).orders[id] ?? null;
  }
  await ensureLegacyAccountsMigrated();
  const row = await withDbRetry((prisma) => prisma.order.findUnique({ where: { id } }));
  if (!row) return null;
  return {
    id: row.id,
    userId: row.userId,
    price: row.price as PriceId,
    amountPaise: row.amountPaise,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Grant Pro for a paid order. Safe to call twice for the same payment (verify and webhook can both arrive). */
export async function grantPro(paymentId: string, orderId: string) {
  if (!hasDatabase()) {
    const { result } = await localAccounts.update((s) => {
      if (s.payments[paymentId]) return { granted: false, account: s.users[s.payments[paymentId].userId] ?? null };
      const order = s.orders[orderId];
      if (!order) return { granted: false, account: null };
      const acct = s.users[order.userId];
      if (!acct) return { granted: false, account: null };
      const start = acct.proUntil && new Date(acct.proUntil).getTime() > Date.now() ? new Date(acct.proUntil) : new Date();
      start.setUTCDate(start.getUTCDate() + PRICES[order.price].days);
      acct.proUntil = start.toISOString();
      s.payments[paymentId] = { id: paymentId, orderId, userId: acct.id, price: order.price, at: new Date().toISOString() };
      return { granted: true, account: acct };
    });
    return result;
  }

  await ensureLegacyAccountsMigrated();
  return withDbRetry((prisma) =>
    prisma.$transaction(async (tx) => {
      const existingPayment = await tx.payment.findUnique({ where: { id: paymentId } });
      if (existingPayment) {
        const existingAcct = await tx.account.findUnique({ where: { id: existingPayment.userId } });
        return { granted: false, account: existingAcct ? toAccount(existingAcct) : null };
      }
      const order = await tx.order.findUnique({ where: { id: orderId } });
      if (!order) return { granted: false, account: null };
      const rows = await tx.$queryRaw<AccountRow[]>`
        SELECT "id", "email", "name", "image", "createdAt", "proUntil", "usageMonth", "usageUsed"
        FROM "Account" WHERE "id" = ${order.userId} FOR UPDATE
      `;
      const acctRow = rows[0];
      if (!acctRow) return { granted: false, account: null };
      const priceId = order.price as PriceId;
      const days = PRICES[priceId]?.days ?? 30;
      const start = acctRow.proUntil && acctRow.proUntil.getTime() > Date.now() ? new Date(acctRow.proUntil) : new Date();
      start.setUTCDate(start.getUTCDate() + days);

      const updated = await tx.account.update({
        where: { id: acctRow.id },
        data: { proUntil: start },
      });
      await tx.payment.create({
        data: { id: paymentId, orderId, userId: acctRow.id, price: order.price },
      });
      return { granted: true, account: toAccount(updated) };
    }),
  );
}

/** Give back the AI use when the AI call failed, so people are never charged for an error. */
export async function refundAi() {
  if (!hasDatabase()) {
    const { result } = await localAccounts.update((s) => {
      const a = s.users[currentUserId()];
      if (!a || a.usage.month !== month() || a.usage.used <= 0) return;
      a.usage.used -= 1;
    });
    return result;
  }

  const id = currentUserId();
  await withDbRetry((prisma) =>
    prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<{ usageMonth: string; usageUsed: number }[]>`
        SELECT "usageMonth", "usageUsed" FROM "Account" WHERE "id" = ${id} FOR UPDATE
      `;
      const row = rows[0];
      if (!row || row.usageMonth !== month() || row.usageUsed <= 0) return;
      await tx.account.update({
        where: { id },
        data: { usageUsed: row.usageUsed - 1 },
      });
    }),
  );
}

/** Spend one AI use around an AI call; refund it if the call throws. */
export async function charged<T>(fn: () => Promise<T>): Promise<T> {
  await consumeAi();
  try {
    return await fn();
  } catch (e) {
    await refundAi();
    throw e;
  }
}
