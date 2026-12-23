// `zeros connect` after its CLI login ran out: the same command routes, opened by passes this computer's key asks for.
// The pass stays in memory. Zeros gives none once somebody ended the sign-in, so only then does serving stop.
import { CliLoginEnded, CliLoginPending, deviceCalls, type VerifiedCliAccount } from "./cli-account";
import { askByKey, type MachineIdentity, type PassAnswer, type PreviewCalls } from "./cli-machine-pass";

export type PassAccount = Pick<VerifiedCliAccount, "accountId" | "sessionId" | "deviceRequest" | "deviceEvents"> & { serverNow(): number };
const RENEW_AHEAD_MS = 60_000;

const LOGIN_ENDED = "This CLI login ended. Run zeros login, then zeros connect again.";
const REFUSED: Record<Exclude<PassAnswer["kind"], "pass" | "ended">, string> = {
  older: LOGIN_ENDED, sign_in_required: LOGIN_ENDED,
  machine_released: "This computer's pairing was removed in Zeros. Pair it again from a Cloud chat with a new code.",
  machine_proof_invalid: "Zeros didn't accept this computer's machine key. Run zeros machine forget, then pair again with a new code.",
  machine_clock_wrong: "This computer's clock is wrong. Correct it, then try again.",
  later: "Zeros sign-in is temporarily unavailable. Retry shortly.",
};

/** The first pass, or a CliLoginEnded or CliLoginPending whose message says why there is none. `skew`: how far Zeros' clock is
 * known to run ahead of `now`. */
export async function openPassAccount(calls: PreviewCalls, identity: MachineIdentity, out: (line: string) => void, now: () => number, skew = 0): Promise<PassAccount> {
  let accepted = 0, held: { pass: string; expiresAt: number } | undefined, accountId: string | undefined, asking: Promise<void> | undefined;
  const serverNow = () => now() + skew;
  const ask = async () => {
    let at = Math.max(serverNow(), accepted + 1), answer = await askByKey(calls, "pass", identity, at);
    // This computer's clock doesn't matter: a sign-in works with a wrong one too.
    if (answer.kind === "machine_clock_wrong" && answer.serverTime !== undefined) {
      skew = answer.serverTime - now();
      at = Math.max(serverNow(), accepted + 1);
      answer = await askByKey(calls, "pass", identity, at);
    }
    if (answer.kind !== "pass") {
      const kind = answer.kind === "ended" ? "later" : answer.kind;
      // A clock or a Zeros that may be right again later ends nothing that serves already.
      throw kind === "later" || kind === "machine_clock_wrong" ? new CliLoginPending(REFUSED[kind]) : new CliLoginEnded(REFUSED[kind]);
    }
    const { given } = answer;
    if (accountId !== undefined && accountId !== given.accountId) throw new CliLoginEnded(LOGIN_ENDED);
    accepted = at;
    skew = Date.parse(given.serverTime) - now();
    held = { pass: given.pass, expiresAt: Date.parse(given.expiresAt) };
    if (accountId === undefined) out(`This CLI login ended. Linked workspaces can still run commands here until ${given.renewableUntil.slice(0, 10)}. To pair this computer again, run zeros login.`);
    accountId = given.accountId;
  };
  const renewed = () => asking ??= ask().finally(() => { asking = undefined; });
  const access = async () => {
    if (!held || held.expiresAt - serverNow() <= RENEW_AHEAD_MS) {
      try { await renewed(); } catch (error) {
        if (error instanceof CliLoginEnded || !held || held.expiresAt <= serverNow()) throw error;
      }
    }
    return held!.pass;
  };
  await access();
  return { accountId: accountId!, sessionId: identity.record.boundSessionId!, serverNow, ...deviceCalls(calls, async send => {
    const pass = await access();
    let reply = await send(pass);
    if (reply.status !== 401) return reply;
    // Ended early: Zeros says now whether by a person.
    await reply.body?.cancel().catch(() => {});
    if (held?.pass === pass) held = undefined;
    reply = await send(await access());
    if (reply.status !== 401) return reply;
    await reply.body?.cancel().catch(() => {});
    throw new CliLoginPending();
  }, now) };
}

/** Serves on the CLI login until it ends, then on passes. */
export function keptServing<T extends PassAccount>(login: T, passes: () => Promise<PassAccount>): PassAccount {
  let current: PassAccount = login, turning: Promise<PassAccount> | undefined;
  const through = async <R>(call: (account: PassAccount) => Promise<R>): Promise<R> => {
    const used = current;
    try { return await call(used); } catch (error) {
      if (!(error instanceof CliLoginEnded) || used !== login) throw error;
    }
    turning ??= passes().then(account => {
      if (account.accountId !== login.accountId) throw new CliLoginEnded(LOGIN_ENDED);
      return current = account;
    }).finally(() => { turning = undefined; });
    return call(current === login ? await turning : current);
  };
  return { accountId: login.accountId, get sessionId() { return current.sessionId; }, serverNow: () => current.serverNow(),
    deviceRequest: (...args) => through(account => account.deviceRequest(...args)),
    deviceEvents: (...args) => through(account => account.deviceEvents(...args)) };
}
