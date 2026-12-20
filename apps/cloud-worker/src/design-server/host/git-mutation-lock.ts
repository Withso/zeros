import { AsyncLocalStorage } from "node:async_hooks";
import { realpath } from "node:fs/promises";
import path from "node:path";
import type * as Engine from "@zeros/design-engine/host/git-mutation-lock";

// The desktop's lane, re-entrant per checkout: a Design route already inside
// its checkout's lane (stage, commit, initialize) re-enters instead of
// deadlocking on itself. A VM checkout is never a linked worktree, so the
// checkout lane is also the repository lane.
const flights = new Map<string, Promise<void>>();
const admissions = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();

async function checkoutKey(workspacePath: string): Promise<string> {
  const resolved = path.resolve(workspacePath);
  try { return await realpath(resolved); } catch { return resolved; }
}

async function admitted(signal: AbortSignal, previous: Promise<void>): Promise<void> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); signal.addEventListener("abort", abort, { once: true }); });
  try { await Promise.race([previous, cancelled]); signal.throwIfAborted(); } finally { signal.removeEventListener("abort", abort); }
}

async function withKey<T>(key: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  const inherited = admissions.getStore();
  if (inherited?.get(key)?.active) return run();
  const previous = flights.get(key) ?? Promise.resolve();
  let release!: () => void;
  const turn = new Promise<void>(resolve => { release = resolve; });
  const queued = previous.then(() => turn);
  flights.set(key, queued);
  const admission = { active: false };
  const scope = new Map(inherited);
  scope.set(key, admission);
  try {
    if (signal) await admitted(signal, previous); else await previous;
    signal?.throwIfAborted();
    admission.active = true;
    return await admissions.run(scope, run);
  } finally {
    admission.active = false;
    release();
    // A cancelled waiter keeps forwarding the previous owner's gate until that owner exits.
    void queued.then(() => { if (flights.get(key) === queued) flights.delete(key); });
  }
}

export const withWorkspaceMutation: typeof Engine.withWorkspaceMutation = async (workspacePath, run, options = {}) => {
  options.signal?.throwIfAborted();
  return withKey(await checkoutKey(workspacePath), run, options.signal);
};

export const withWorkspaceGitMutation: typeof Engine.withWorkspaceGitMutation = async (workspacePath, run) => {
  const key = await checkoutKey(workspacePath);
  const active = [...admissions.getStore() ?? []].find(([, admission]) => admission.active)?.[0];
  if (active && active !== key) throw new Error("A nested Git mutation cannot target a different checkout; finish the current mutation first.");
  return withKey(key, run);
};
