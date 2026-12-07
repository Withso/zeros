import { DIRECT_GRANT_LIFE, type DirectGrantLifeReply } from "@zeros/protocol/workspace-sync";

/** A grant is accepted for 60 s after it is signed: its expiresAt is the signing time plus this. */
const GRANT_WINDOW_MS = 60_000;
const MAX_LIFE_MS = (DIRECT_GRANT_LIFE.lifeSeconds - DIRECT_GRANT_LIFE.skewSeconds) * 1000;
/** direct-grant-life-v1: renew once less than this remains of a socket's life. */
export const RENEW_UNDER_MS = DIRECT_GRANT_LIFE.renewUnderMs;

/** How long the worker keeps a terminal or read socket on this grant, counted from its receipt here: `deadlineAt` less
 * the signing time (expiresAt less the grant window). Both are the control plane's clock, so this Mac's clock never
 * enters; network time only shortens what is left, inside RENEW_UNDER_MS. Undefined without `deadlineAt` (an older
 * control plane, the flag off, or a worker without the feature): the caller keeps its fixed schedule. */
export function directGrantLifeMs(reply: Pick<DirectGrantLifeReply, "expiresAt" | "deadlineAt">): number | undefined {
  if (!reply.deadlineAt) return undefined;
  const ms = Date.parse(reply.deadlineAt) - (Date.parse(reply.expiresAt) - GRANT_WINDOW_MS);
  return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_LIFE_MS) : undefined;
}
