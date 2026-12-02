"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { EXAMS, SUBJECTS } from "@/lib/taxonomy";
import { Card, button, cx } from "./ui";

export interface JobInfo {
  id: string;
  name: string;
  pages: number;
  parts: number;
  nextPart: number;
  added: number;
  found: number;
  duplicates: number;
  method: string;
  warnings: string[];
  status: "running" | "done";
}

const field = "w-full rounded-lg border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-brand";

export function UploadForm({ hasKey, pending = [] }: { hasKey: boolean; pending?: JobInfo[] }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [drag, setDrag] = useState(false);
  const [exam, setExam] = useState("");
  const [subject, setSubject] = useState("");
  const [year, setYear] = useState("");
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<JobInfo | null>(null);
  const [stage, setStage] = useState("");
  const [error, setError] = useState("");
  const [finished, setFinished] = useState<JobInfo | null>(null);
  const input = useRef<HTMLInputElement>(null);

  function pick(f: File | undefined | null) {
    setError("");
    setFinished(null);
    if (!f) return;
    if (!/\.pdf$/i.test(f.name)) return setError("Please choose a PDF file.");
    if (f.size > 1024 * 1024 * 1024) return setError("That PDF is larger than 1 GB. Please split it into parts.");
    setFile(f);
  }

  /** Read the PDF one slice (about 10%) at a time. Each slice is saved before the next one begins. */
  async function readSlices(start: JobInfo) {
    let cur = start;
    setJob(cur);
    while (cur.status === "running") {
      setStage(`Reading part ${cur.nextPart + 1} of ${cur.parts}`);
      const res = await fetch(`/api/upload/${cur.id}/next`, { method: "POST" });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Reading stopped. You can continue from this page.");
      cur = j.job as JobInfo;
      setJob(cur);
      router.refresh();
    }
    setFinished(cur);
    setJob(null);
  }

  async function run(begin: () => Promise<JobInfo>) {
    setBusy(true);
    setError("");
    setFinished(null);
    try {
      await readSlices(await begin());
      setFile(null);
    } catch (e) {
      setError((e as Error).message);
      router.refresh();
    } finally {
      setBusy(false);
      setStage("");
    }
  }

  function submit() {
    if (!file) return;
    run(async () => {
      setStage("Sending your PDF");
      const q = new URLSearchParams();
      if (exam) q.set("exam", exam);
      if (subject) q.set("subject", subject);
      if (year) q.set("year", year);
      // The file is sent as the raw body, so the browser streams it from disk instead of loading it into memory.
      const res = await fetch(`/api/upload?${q}`, { method: "POST", headers: { "x-file-name": encodeURIComponent(file.name), "content-type": "application/pdf" }, body: file });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || "Upload failed");
      return j.job as JobInfo;
    });
  }

  async function discard(id: string) {
    await fetch(`/api/upload/${id}`, { method: "DELETE" });
    router.refresh();
  }

  const pct = job ? Math.round((job.nextPart / Math.max(1, job.parts)) * 100) : 0;

  return (
    <div className="space-y-5">
      {!hasKey && (
        <div className="rounded-2xl border border-warn/40 bg-warn-soft p-4 text-sm">
          <strong>AI is not configured.</strong> Without an AI key (<code>GEMINI_API_KEY</code> or <code>ANTHROPIC_API_KEY</code>) only the basic pattern parser runs (needs numbered questions with (a)–(d) options and answers). It will not classify topics or read scanned PDFs. See the README to enable full AI extraction.
        </div>
      )}

      {!busy &&
        pending.map((p) => (
          <Card key={p.id} className="border-warn/40">
            <h2 className="text-lg font-bold">Finish reading {p.name}</h2>
            <p className="mt-1 text-sm text-muted">
              {p.nextPart} of {p.parts} parts are done, with {p.added} questions saved so far.
            </p>
            <div className="mt-3 flex gap-2">
              <button className={button("primary")} onClick={() => run(async () => p)}>
                Continue
              </button>
              <button className={button("ghost")} onClick={() => confirm("Stop reading this PDF? The questions already saved will stay.") && discard(p.id)}>
                Stop
              </button>
            </div>
          </Card>
        ))}

      <Card>
        <div
          onDragOver={(e) => (e.preventDefault(), setDrag(true))}
          onDragLeave={() => setDrag(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDrag(false);
            pick(e.dataTransfer.files[0]);
          }}
          onClick={() => !busy && input.current?.click()}
          onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
          role="button"
          tabIndex={0}
          aria-label="Choose a PDF to upload"
          className={cx("cursor-pointer rounded-2xl border-2 border-dashed p-10 text-center transition", drag ? "border-brand bg-brand-soft" : "border-line hover:bg-surface-2")}
        >
          <input ref={input} type="file" accept="application/pdf,.pdf" hidden onChange={(e) => pick(e.target.files?.[0])} />
          <div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-xl bg-brand-soft text-brand">
            <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M12 16V4m0 0l-4 4m4-4l4 4M4 20h16" />
            </svg>
          </div>
          {file ? (
            <p className="font-medium">
              {file.name} <span className="text-sm font-normal text-muted">({(file.size / 1024 / 1024).toFixed(1)} MB)</span>
            </p>
          ) : (
            <>
              <p className="text-lg font-bold">Drop a PDF here, or tap to choose one</p>
              <p className="mt-1 text-sm text-muted">Question papers, mock tests or MCQ books, up to 1 GB</p>
            </>
          )}
        </div>

        <details className="mt-5">
          <summary className="cursor-pointer text-sm font-semibold text-muted hover:text-ink">Help the AI with details (optional)</summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <label className="text-sm">
              <span className="mb-1 block text-muted">Exam</span>
              <select className={field} value={exam} onChange={(e) => setExam(e.target.value)} disabled={busy}>
                <option value="">Detect automatically</option>
                {EXAMS.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted">Subject</span>
              <select className={field} value={subject} onChange={(e) => setSubject(e.target.value)} disabled={busy}>
                <option value="">Detect automatically</option>
                {SUBJECTS.map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-muted">Year of paper</span>
              <input className={field} inputMode="numeric" maxLength={4} placeholder="e.g. 2022" value={year} onChange={(e) => setYear(e.target.value.replace(/\D/g, ""))} disabled={busy} />
            </label>
          </div>
        </details>

        <div className="mt-5 flex items-center gap-3">
          <button className={button("primary")} disabled={!file || busy} onClick={submit}>
            {busy ? "Reading your PDF…" : "Add questions"}
          </button>
          {file && !busy && (
            <button className={button("ghost")} onClick={() => setFile(null)}>
              Remove
            </button>
          )}
        </div>

        {busy && (
          <div className="mt-5" aria-live="polite">
            <div className="mb-1 flex justify-between text-sm text-muted">
              <span>{stage || "Working…"}</span>
              <span>{job ? `${job.added} questions saved` : ""}</span>
            </div>
            <div className="h-2 overflow-hidden rounded-full bg-surface-2">
              <div className="h-full rounded-full bg-brand transition-all" style={{ width: `${Math.max(pct, 4)}%` }} />
            </div>
            <p className="mt-2 text-xs text-muted">
              {job && job.parts > 1
                ? `This PDF is read in ${job.parts} parts. Each part is saved when it finishes, so you can already practise the first questions. If you close this page, come back here and press Continue.`
                : "This can take a few minutes. Keep this tab open."}
            </p>
          </div>
        )}

        {error && (
          <p role="alert" className="mt-4 rounded-lg bg-bad-soft px-3 py-2 text-sm text-bad">
            {error}
          </p>
        )}
      </Card>

      {finished && (
        <Card className="border-good/40">
          <h2 className="text-lg font-bold">{finished.added > 0 ? `Added ${finished.added} questions to your bank` : "No new questions were added"}</h2>
          <p className="mt-1 text-sm text-muted">
            Found {finished.found} in {finished.pages} pages{finished.duplicates ? `, ${finished.duplicates} duplicates skipped` : ""}.
          </p>
          {finished.warnings.map((w) => (
            <p key={w} className="mt-2 rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">
              {w}
            </p>
          ))}
          {finished.found === 0 && <p className="mt-3 text-sm">No multiple-choice questions were found. Check that the PDF has MCQs with options.</p>}
          {finished.added > 0 && (
            <div className="mt-4 flex flex-wrap gap-2">
              <Link href={`/practice?docId=${finished.id}`} className={button("primary")}>
                Start practising
              </Link>
              <Link href={`/library?docId=${finished.id}`} className={button("secondary")}>
                See the questions
              </Link>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
