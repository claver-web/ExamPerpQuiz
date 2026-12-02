import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { auth } from "@/auth";
import { getAccount, upsertAccount, type Account } from "./accounts";
import { friendlyError } from "./ai";
import { PlanLimitError } from "./plans";
import { loadUserDB } from "./db";
import { runAs } from "./scope";

/** The signed-in account, or null. */
export async function currentUser(): Promise<Account | null> {
  if (process.env.NODE_ENV === "development" && process.env.DEV_LOGIN_EMAIL) {
    // Local testing only. The x-dev-user header picks which fake person to act as.
    const who = ((await headers()).get("x-dev-user") || "me").replace(/[^a-z0-9]/gi, "").slice(0, 20) || "me";
    const id = "dev-" + createHash("sha1").update(who).digest("hex").slice(0, 12);
    return (await getAccount(id)) ?? await upsertAccount({ id, email: who === "me" ? process.env.DEV_LOGIN_EMAIL : `${who}@dev.local`, name: who });
  }
  const session = await auth();
  const id = session?.user?.id;
  if (!id) return null;
  return getAccount(id);
}

/** Wrap a route handler so it only runs for a signed-in user, with that user's data in scope. */
export function authed<C = unknown>(handler: (req: Request, ctx: C) => Promise<Response> | Response) {
  return async (req: Request, ctx: C): Promise<Response> => {
    const user = await currentUser();
    if (!user) return Response.json({ error: "Sign in to continue." }, { status: 401 });
    try {
      return await runAs({ id: user.id, db: await loadUserDB(user.id) }, () => handler(req, ctx));
    } catch (e) {
      if (e instanceof PlanLimitError) return Response.json({ error: e.message, code: e.code }, { status: 402 });
      return Response.json({ error: friendlyError(e) }, { status: 500 });
    }
  };
}

/** Wrap a page so it redirects to /signin when signed out and reads the signed-in user's data when signed in. */
export function scoped<P = unknown>(render: (props: P, user: Account) => ReactNode | Promise<ReactNode>) {
  return async function ScopedPage(props: P) {
    const user = await currentUser();
    if (!user) redirect("/signin");
    return runAs({ id: user.id, db: await loadUserDB(user.id) }, () => render(props, user));
  };
}
