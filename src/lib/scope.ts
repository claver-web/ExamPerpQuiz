import type { DB } from "./types";
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Whose data the current request is allowed to touch. Every route and page runs inside runAs(scope, ...),
 * so the data layer can never be reached without a signed-in user. Kept on globalThis because Next can
 * load this module more than once (route bundles vs page bundles).
 */
type Scope = { id: string; db: DB };
const g = globalThis as unknown as { __scope?: AsyncLocalStorage<Scope> };
const als = (g.__scope ??= new AsyncLocalStorage<Scope>());

export const runAs = <T>(scope: Scope, fn: () => T): T => als.run(scope, fn);

export function currentScope(): Scope {
  const scope = als.getStore();
  if (!scope) throw new Error("No signed-in user for this request.");
  return scope;
}

export const currentUserId = () => currentScope().id;
