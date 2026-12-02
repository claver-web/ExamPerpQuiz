import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, TEMP_DIR, writeFileAtomic } from "./data-dir";
import { insertQuestions, getDB, mutate, uid } from "./db";
import { activeProvider } from "./ai";
import { closePdf, extractSlice, normalizeExtracted, openPdf, pageTexts, tailAnswerKey, type Hints, type PdfSource } from "./extract";
import { deleteGeminiFile, uploadPdfToGemini, type GeminiFile } from "./llm";
import { hasDatabase, withDbRetry } from "./prisma";
import { safeId } from "./accounts";
import { currentUserId } from "./scope";

/**
 * Big PDFs are read in slices of about 10% of the pages. Each slice is finished and saved before the next
 * one starts, so students can already practise the first questions and a closed tab or restart loses nothing:
 * the job record tracks which slice is next.
 */
export interface Job {
  id: string;
  userId: string;
  name: string;
  hints: Hints;
  /** Whether AI reading was paid for at the start. */
  useAi: boolean;
  pages: number;
  partSize: number;
  parts: number;
  nextPart: number;
  added: number;
  found: number;
  duplicates: number;
  method: "text" | "vision" | "heuristic";
  warnings: string[];
  key: string;
  /** The PDF uploaded to Gemini for reading pages as images. Created the first time a part needs it. */
  geminiFile?: GeminiFile & { at: number };
  status: "running" | "done";
  createdAt: string;
}

export type JobView = Omit<Job, "userId" | "key" | "hints" | "useAi" | "createdAt">;

const DIR = path.join(DATA_DIR, "uploads");
const jobFile = (id: string) => path.join(DIR, `${safeId(id)}.json`);
export const pdfFile = (id: string) => path.join(DIR, `${safeId(id)}.pdf`);
export const uploadTmp = () => path.join(TEMP_DIR, `${uid()}.part`);

const g = globalThis as unknown as { __uploadRunning?: Set<string> };
const running = (g.__uploadRunning ??= new Set<string>());

export const view = (j: Job): JobView => ({
  id: j.id,
  name: j.name,
  pages: j.pages,
  partSize: j.partSize,
  parts: j.parts,
  nextPart: j.nextPart,
  added: j.added,
  found: j.found,
  duplicates: j.duplicates,
  method: j.method,
  warnings: j.warnings,
  status: j.status,
});

function readLocal(id: string): Job | null {
  try {
    const j = JSON.parse(fs.readFileSync(jobFile(id), "utf8")) as Job;
    return j.userId === currentUserId() ? j : null;
  } catch {
    return null;
  }
}
const writeLocal = (j: Job) => writeFileAtomic(jobFile(j.id), JSON.stringify(j));

function toJob(row: {
  id: string;
  userId: string;
  name: string;
  hints: unknown;
  useAi: boolean;
  pages: number;
  partSize: number;
  parts: number;
  nextPart: number;
  added: number;
  found: number;
  duplicates: number;
  method: string;
  warnings: unknown;
  answerKey: string;
  geminiFile: unknown;
  status: string;
  createdAt: Date;
}): Job {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    hints: (row.hints ?? {}) as Hints,
    useAi: row.useAi,
    pages: row.pages,
    partSize: row.partSize,
    parts: row.parts,
    nextPart: row.nextPart,
    added: row.added,
    found: row.found,
    duplicates: row.duplicates,
    method: row.method as Job["method"],
    warnings: Array.isArray(row.warnings) ? (row.warnings as string[]) : [],
    key: row.answerKey,
    geminiFile: (row.geminiFile as Job["geminiFile"]) ?? undefined,
    status: row.status as Job["status"],
    createdAt: row.createdAt.toISOString(),
  };
}

/** The PDF's entry in the person's list. When it is deleted, the job must stop instead of saving orphan questions. */
const hasDoc = (id: string) => getDB().documents.some((d) => d.id === id);
const GONE = "This PDF was deleted, so reading stopped.";

export async function getJob(id: string): Promise<Job | null> {
  if (!hasDatabase()) return readLocal(id);
  const row = await withDbRetry((prisma) =>
    prisma.uploadJob.findFirst({
      where: { id, userId: currentUserId() },
      select: {
        id: true, userId: true, name: true, hints: true, useAi: true, pages: true, partSize: true,
        parts: true, nextPart: true, added: true, found: true, duplicates: true, method: true,
        warnings: true, answerKey: true, geminiFile: true, status: true, createdAt: true,
      },
    }),
  );
  return row ? toJob(row) : null;
}

/** Uploads this person started but did not finish. */
export async function pendingJobs(): Promise<JobView[]> {
  if (!hasDatabase()) {
    let files: string[] = [];
    try {
      files = fs.readdirSync(DIR).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const out: Job[] = [];
    for (const f of files) {
      const j = readLocal(f.slice(0, -5));
      if (j && j.status === "running" && fs.existsSync(pdfFile(j.id)) && hasDoc(j.id)) out.push(j);
    }
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(view);
  }

  const rows = await withDbRetry((prisma) =>
    prisma.uploadJob.findMany({
      where: { userId: currentUserId(), status: "running", pdfData: { not: null } },
      orderBy: { createdAt: "asc" },
      select: {
        id: true, userId: true, name: true, hints: true, useAi: true, pages: true, partSize: true,
        parts: true, nextPart: true, added: true, found: true, duplicates: true, method: true,
        warnings: true, answerKey: true, geminiFile: true, status: true, createdAt: true,
      },
    }),
  );
  return rows.map(toJob).filter((j) => hasDoc(j.id)).map(view);
}

/** Move a temp file across filesystems safely. */
function moveFile(src: string, dest: string) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    fs.copyFileSync(src, dest);
    fs.rmSync(src, { force: true });
  }
}

/** Take a finished upload (already on disk at `tmp`), count its pages and set up the slices. */
export async function createJob(tmp: string, name: string, hints: Hints, useAi: boolean): Promise<Job> {
  const id = uid();
  if (!hasDatabase()) {
    moveFile(tmp, pdfFile(id));
    try {
      const buf = fs.readFileSync(pdfFile(id));
      const pdf = await openPdf(buf);
      const pages = pdf.numPages;
      if (!pages) throw new Error("This PDF has no pages.");
      const partSize = pages <= 40 ? pages : Math.ceil(pages / 10);
      const parts = Math.ceil(pages / partSize);
      const key = tailAnswerKey(await pageTexts(pdf, Math.max(1, pages - partSize + 1), pages));
      await closePdf(pdf);
      const job: Job = { id, userId: currentUserId(), name, hints, useAi, pages, partSize, parts, nextPart: 0, added: 0, found: 0, duplicates: 0, method: "text", warnings: [], key, status: "running", createdAt: new Date().toISOString() };
      await mutate((db) => {
        db.documents.push({ id, name, pages, questionCount: 0, method: "text", uploadedAt: job.createdAt });
      });
      writeLocal(job);
      return job;
    } catch (e) {
      fs.rmSync(pdfFile(id), { force: true });
      throw e;
    }
  }

  const buf = fs.readFileSync(tmp);
  fs.rmSync(tmp, { force: true });
  const pdf = await openPdf(buf);
  const pages = pdf.numPages;
  if (!pages) {
    await closePdf(pdf);
    throw new Error("This PDF has no pages.");
  }
  const partSize = pages <= 40 ? pages : Math.ceil(pages / 10);
  const parts = Math.ceil(pages / partSize);
  const key = tailAnswerKey(await pageTexts(pdf, Math.max(1, pages - partSize + 1), pages));
  await closePdf(pdf);

  const createdAt = new Date();
  await mutate((db) => {
    db.documents.push({ id, name, pages, questionCount: 0, method: "text", uploadedAt: createdAt.toISOString() });
  });
  const row = await withDbRetry((prisma) =>
    prisma.uploadJob.create({
      data: {
        id,
        userId: currentUserId(),
        name,
        hints: hints as object,
        useAi,
        pages,
        partSize,
        parts,
        nextPart: 0,
        added: 0,
        found: 0,
        duplicates: 0,
        method: "text",
        warnings: [],
        answerKey: key,
        pdfData: buf,
        status: "running",
        createdAt,
      },
      select: {
        id: true, userId: true, name: true, hints: true, useAi: true, pages: true, partSize: true,
        parts: true, nextPart: true, added: true, found: true, duplicates: true, method: true,
        warnings: true, answerKey: true, geminiFile: true, status: true, createdAt: true,
      },
    }),
  );
  return toJob(row);
}

/** Read the next slice, save its questions, and move on. Safe to call again after a failure: it retries the same slice. */
export async function runNextPart(id: string): Promise<Job> {
  let job: Job | null;
  let buf: Buffer;

  if (!hasDatabase()) {
    job = readLocal(id);
    if (!job) throw new Error("This upload was not found. Please add the PDF again.");
    if (job.status === "done") return job;
    if (!hasDoc(id)) {
      await cancelJob(id);
      throw new Error(GONE);
    }
    buf = fs.readFileSync(pdfFile(id));
  } else {
    const row = await withDbRetry((prisma) => prisma.uploadJob.findFirst({ where: { id, userId: currentUserId() } }));
    if (!row) throw new Error("This upload was not found. Please add the PDF again.");
    job = toJob(row);
    if (job.status === "done") return job;
    if (!hasDoc(id)) {
      await cancelJob(id);
      throw new Error(GONE);
    }
    if (!row.pdfData) throw new Error("This PDF upload expired or finished. Please add the PDF again.");
    buf = Buffer.from(row.pdfData);
  }

  if (running.has(id)) throw new Error("This PDF is already being read.");
  running.add(id);
  try {
    const from = job.nextPart * job.partSize + 1;
    const to = Math.min(job.pages, from + job.partSize - 1);
    const textFrom = Math.max(1, from - 1); // one page of overlap so a question cut by the slice edge is still read
    const pdf = await openPdf(buf);
    const pages = await pageTexts(pdf, textFrom, to);
    await closePdf(pdf);

    // Pages whose questions are pictures are read visually. Gemini gets the file once; the link is reused by later parts.
    const visionSource = async (): Promise<PdfSource | null> => {
      if (activeProvider() === "gemini") {
        const stale = !job.geminiFile || Date.now() - job.geminiFile.at > 40 * 3600_000; // Gemini keeps files for 48 hours
        if (stale) {
          if (!hasDatabase()) {
            job.geminiFile = { ...(await uploadPdfToGemini(pdfFile(id), job.name)), at: Date.now() };
            writeLocal(job);
          } else {
            fs.mkdirSync(TEMP_DIR, { recursive: true });
            const tmpPdf = path.join(TEMP_DIR, `${id}-${uid()}.pdf`);
            fs.writeFileSync(tmpPdf, buf);
            try {
              job.geminiFile = { ...(await uploadPdfToGemini(tmpPdf, job.name)), at: Date.now() };
            } finally {
              fs.rmSync(tmpPdf, { force: true });
            }
            await withDbRetry((prisma) =>
              prisma.uploadJob.update({
                where: { id },
                data: { geminiFile: job.geminiFile as object },
              }),
            );
          }
        }
        return { uri: job.geminiFile!.uri };
      }
      return buf.length <= 30 * 1024 * 1024 ? { b64: buf.toString("base64") } : null;
    };

    const slice = await extractSlice({ pages, firstPage: textFrom, hints: job.hints, useAi: job.useAi, key: job.key, visionSource });
    const questions = normalizeExtracted(slice.raw, job.hints, { source: "pdf", docId: job.id, sourceName: job.name, sourceUrl: null });
    // Reading a part takes minutes. If the person deleted the PDF meanwhile, drop this part.
    const counts = await mutate((db) => {
      const doc = db.documents.find((d) => d.id === job.id);
      if (!doc) return null;
      const counts = insertQuestions(db, questions);
      doc.questionCount += counts.added.length;
      if (job.nextPart === 0 || slice.method !== "heuristic") doc.method = slice.method;
      return counts;
    });
    if (!counts) {
      await cancelJob(id);
      throw new Error(GONE);
    }
    const { added, duplicates } = counts;

    job.nextPart += 1;
    job.added += added.length;
    job.found += questions.length;
    job.duplicates += duplicates;
    if (job.nextPart === 1 || slice.method !== "heuristic") job.method = slice.method;
    job.warnings = [...new Set([...job.warnings, ...slice.warnings])].slice(0, 12);
    if (job.nextPart >= job.parts) job.status = "done";

    if (!hasDatabase()) {
      writeLocal(job);
      if (job.status === "done") {
        fs.rmSync(pdfFile(id), { force: true });
        if (job.geminiFile) await deleteGeminiFile(job.geminiFile.name);
      }
    } else {
      await withDbRetry((prisma) =>
        prisma.uploadJob.update({
          where: { id },
          data: {
            nextPart: job.nextPart,
            added: job.added,
            found: job.found,
            duplicates: job.duplicates,
            method: job.method,
            warnings: job.warnings,
            geminiFile: job.geminiFile ? (job.geminiFile as object) : undefined,
            status: job.status,
            ...(job.status === "done" ? { pdfData: null } : {}),
          },
        }),
      );
      if (job.status === "done" && job.geminiFile) {
        await deleteGeminiFile(job.geminiFile.name);
      }
    }
    return job;
  } finally {
    running.delete(id);
  }
}

/** Stop reading. Questions already saved stay. */
export async function cancelJob(id: string): Promise<boolean> {
  if (!hasDatabase()) {
    const job = readLocal(id);
    if (!job) return false;
    fs.rmSync(pdfFile(id), { force: true });
    fs.rmSync(jobFile(id), { force: true });
    if (job.geminiFile) void deleteGeminiFile(job.geminiFile.name);
    return true;
  }

  const job = await getJob(id);
  if (!job) return false;
  await withDbRetry((prisma) => prisma.uploadJob.deleteMany({ where: { id, userId: currentUserId() } }));
  if (job.geminiFile) void deleteGeminiFile(job.geminiFile.name);
  return true;
}
