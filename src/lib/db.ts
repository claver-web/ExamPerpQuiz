import crypto from "node:crypto";
import { userFile } from "./accounts";
import { hasDatabase, withDbRetry } from "./prisma";
import { fileStateStore, readLegacyState } from "./storage";
import { emptyLearn } from "./learn-types";
import { currentScope } from "./scope";
import type { DB, Question, QuestionFilters } from "./types";

const empty = (): DB => ({
  version: 1,
  questions: [],
  documents: [],
  attempts: [],
  sessions: [],
  bookmarks: [],
  notes: {},
  learn: emptyLearn(),
  settings: { agentQuestions: false },
  news: [],
  newsFetched: {},
});

const normalizeDB = (parsed: Partial<DB> | null | undefined): DB => ({
  ...empty(),
  ...parsed,
  learn: { ...emptyLearn(), ...parsed?.learn },
  settings: { agentQuestions: false, ...parsed?.settings },
});

async function seedUserDB(id: string): Promise<DB> {
  const legacy = await readLegacyState<DB>(`user:${id}`, userFile(id));
  return normalizeDB(legacy);
}

export async function loadUserDB(id: string): Promise<DB> {
  if (!hasDatabase()) {
    return fileStateStore<DB>(userFile(id), normalizeDB).read();
  }
  const existing = await withDbRetry((prisma) => prisma.userQuizState.findUnique({ where: { userId: id } }));
  if (existing) return normalizeDB(existing.data as Partial<DB>);

  const initial = await seedUserDB(id);
  const payload = JSON.stringify(initial);
  const saved = await withDbRetry(async (prisma) => {
    await prisma.$executeRaw`
      INSERT INTO "UserQuizState" ("userId", "data", "updatedAt")
      VALUES (${id}, ${payload}::jsonb, NOW())
      ON CONFLICT ("userId") DO NOTHING
    `;
    return prisma.userQuizState.findUnique({ where: { userId: id } });
  });
  return normalizeDB((saved?.data as Partial<DB>) ?? initial);
}

export function getDB(): DB {
  return currentScope().db;
}

export async function mutate<T>(fn: (db: DB) => T): Promise<T> {
  const scope = currentScope();
  if (!hasDatabase()) {
    const { state, result } = await fileStateStore<DB>(userFile(scope.id), normalizeDB).update(fn);
    scope.db = state;
    return result;
  }

  const { state, result } = await withDbRetry((prisma) =>
    prisma.$transaction(async (tx) => {
      let rows = await tx.$queryRaw<{ data: unknown }[]>`
        SELECT "data" FROM "UserQuizState" WHERE "userId" = ${scope.id} FOR UPDATE
      `;
      if (rows.length === 0) {
        const initial = await seedUserDB(scope.id);
        const payload = JSON.stringify(initial);
        await tx.$executeRaw`
          INSERT INTO "UserQuizState" ("userId", "data", "updatedAt")
          VALUES (${scope.id}, ${payload}::jsonb, NOW())
          ON CONFLICT ("userId") DO NOTHING
        `;
        rows = await tx.$queryRaw<{ data: unknown }[]>`
          SELECT "data" FROM "UserQuizState" WHERE "userId" = ${scope.id} FOR UPDATE
        `;
      }
      const current = normalizeDB((rows[0]?.data as Partial<DB>) ?? {});
      const res = fn(current);
      const updatedPayload = JSON.stringify(current);
      await tx.$executeRaw`
        UPDATE "UserQuizState"
        SET "data" = ${updatedPayload}::jsonb, "updatedAt" = NOW()
        WHERE "userId" = ${scope.id}
      `;
      return { state: current, result: res };
    }),
  );
  scope.db = state;
  return result;
}

export const uid = () => crypto.randomUUID();

export function questionHash(text: string, options: string[]): string {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return crypto
    .createHash("sha1")
    .update(norm(text) + "|" + options.map(norm).sort().join("|"))
    .digest("hex");
}

/**
 * Questions students are allowed to see. Agent-made questions (AI-generated from a PDF, or found on
 * the web) stay hidden unless the agent option is switched on, so by default it is PDF MCQs only.
 */
export function visibleQuestions(db: DB): Question[] {
  // Questions written from news stories are always shown: fetching the news is an explicit request for them.
  return db.settings.agentQuestions ? db.questions : db.questions.filter((q) => q.source === "pdf" || !!q.newsId);
}

export function filterQuestions(db: DB, f: QuestionFilters): Question[] {
  const bm = f.bookmarked ? new Set(db.bookmarks) : null;
  const q = f.q?.toLowerCase().trim();
  return visibleQuestions(db).filter((x) => {
    if (f.exam && x.exam !== f.exam) return false;
    if (f.subject && x.subject !== f.subject) return false;
    if (f.topic && x.topic !== f.topic) return false;
    if (f.difficulty && x.difficulty !== f.difficulty) return false;
    if (f.year && x.year !== f.year) return false;
    if (f.docId && x.docId !== f.docId) return false;
    if (f.source && x.source !== f.source) return false;
    if (bm && !bm.has(x.id)) return false;
    if (
      q &&
      !(
        x.text.toLowerCase().includes(q) ||
        x.topic.toLowerCase().includes(q) ||
        x.options.some((o) => o.toLowerCase().includes(q))
      )
    )
      return false;
    return true;
  });
}

export function parseFilters(
  sp: URLSearchParams | Record<string, string | string[] | undefined>,
): QuestionFilters {
  const get = (k: string) => {
    const v = sp instanceof URLSearchParams ? sp.get(k) : sp[k];
    const s = Array.isArray(v) ? v[0] : v;
    return s && s.trim() ? s.trim() : undefined;
  };
  const year = get("year");
  return {
    exam: get("exam"),
    subject: get("subject"),
    topic: get("topic"),
    difficulty: get("difficulty"),
    year: year && /^\d{4}$/.test(year) ? Number(year) : undefined,
    docId: get("docId"),
    source: get("source"),
    bookmarked: get("bookmarked") === "1",
    q: get("q"),
  };
}

export interface Facets {
  exams: { value: string; count: number }[];
  subjects: { value: string; count: number }[];
  topics: { value: string; subject: string; count: number }[];
  years: { value: number; count: number }[];
  difficulties: { value: string; count: number }[];
  total: number;
}

export function getFacets(db: DB, within?: QuestionFilters): Facets {
  const qs = within ? filterQuestions(db, within) : visibleQuestions(db);
  const count = <K extends string | number>(keys: K[]) => {
    const m = new Map<K, number>();
    keys.forEach((k) => m.set(k, (m.get(k) ?? 0) + 1));
    return [...m.entries()].map(([value, count]) => ({ value, count }));
  };
  const topicMap = new Map<string, { value: string; subject: string; count: number }>();
  for (const q of qs) {
    const key = q.subject + "::" + q.topic;
    const cur = topicMap.get(key);
    if (cur) cur.count++;
    else topicMap.set(key, { value: q.topic, subject: q.subject, count: 1 });
  }
  return {
    exams: count(qs.map((q) => q.exam).filter((x): x is string => !!x)).sort((a, b) => b.count - a.count),
    subjects: count(qs.map((q) => q.subject)).sort((a, b) => b.count - a.count),
    topics: [...topicMap.values()].sort((a, b) => b.count - a.count),
    years: count(qs.map((q) => q.year).filter((x): x is number => !!x)).sort((a, b) => b.value - a.value),
    difficulties: count(qs.map((q) => q.difficulty)),
    total: qs.length,
  };
}

/** Insert questions, skipping duplicates. Returns counts. */
type NewQuestion = Omit<Question, "id" | "hash" | "createdAt">;
export function addQuestions(items: NewQuestion[]) {
  return mutate((db) => insertQuestions(db, items));
}

export function insertQuestions(db: DB, items: NewQuestion[]) {
  const seen = new Set(db.questions.map((q) => q.hash));
  const added: Question[] = [];
  let duplicates = 0;
  for (const it of items) {
    const hash = questionHash(it.text, it.options);
    if (seen.has(hash)) {
      duplicates++;
      continue;
    }
    seen.add(hash);
    const q: Question = { ...it, id: uid(), hash, createdAt: new Date().toISOString() };
    db.questions.push(q);
    added.push(q);
  }
  return { added, duplicates };
}
