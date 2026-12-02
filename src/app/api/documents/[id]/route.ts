import { authed } from "@/lib/user";
import { mutate } from "@/lib/db";
import { cancelJob } from "@/lib/upload-jobs";

export const dynamic = "force-dynamic";

/** Delete a document and all questions that came from it. Attempt history for those questions is removed too. */
async function DELETEHandler(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  await cancelJob(id); // stop reading it if it is still being read
  const removed = await mutate((db) => {
    const ids = new Set(db.questions.filter((q) => q.docId === id).map((q) => q.id));
    db.questions = db.questions.filter((q) => q.docId !== id);
    db.documents = db.documents.filter((d) => d.id !== id);
    db.attempts = db.attempts.filter((a) => !ids.has(a.questionId));
    db.bookmarks = db.bookmarks.filter((b) => !ids.has(b));
    for (const k of ids) delete db.notes[k];
    for (const s of db.sessions) {
      s.questionIds = s.questionIds.filter((q) => !ids.has(q));
    }
    db.sessions = db.sessions.filter((s) => s.questionIds.length > 0);
    return ids.size;
  });
  return Response.json({ ok: true, removed });
}

export const DELETE = authed(DELETEHandler);
