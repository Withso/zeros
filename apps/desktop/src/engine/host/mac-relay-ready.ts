import { setTimeout as sleep } from "node:timers/promises";
import { stagingTarget } from "../../../../relay/src/staging-proof";

/** A new staging window can answer on one edge while another still refuses
 * registration. Probe without a signature, so readiness never takes a room. */
export async function waitForMacRelay(origin: string, signal: AbortSignal) {
  if (!stagingTarget(origin).startsWith("https://")) throw new Error("Expected a staging Relay");
  const probe = async () => {
    const reply = await fetch(origin + "/issuer/reserve", {
      method: "POST", body: "{}", headers: { "Content-Type": "application/json" }, redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    }).catch(() => undefined);
    await reply?.body?.cancel().catch(() => {});
    return reply?.status === 401;
  };
  for (let rounds = -1; ; ) {
    signal.throwIfAborted();
    const answers = await Promise.all(Array.from({ length: rounds < 0 ? 1 : 6 }, probe));
    signal.throwIfAborted();
    rounds = answers.every(Boolean) ? rounds + 1 : -1;
    if (rounds === 3) return;
    await sleep(rounds < 0 ? 5000 : 1500, undefined, { signal });
  }
}
