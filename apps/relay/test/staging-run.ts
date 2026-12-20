import { setTimeout as delay } from "node:timers/promises";
import { ed25519 } from "@noble/curves/ed25519.js";
import { encode, registrationMessage } from "../src/ticket";
import { issueHostTicket, type ReservationResult } from "../src/issuer";
import {
  proofBytes,
  duration,
  stagingTarget,
  syntheticSlot,
} from "../src/staging-proof";

// Reserve for a fully awake fleet for the entire window and charge the
// harness a deliberately high internal allowance per interaction. This
// bounds the generated workload independently of delayed provider billing.
export function checkBudget(
  requests: number,
  messages: number,
  bytes: number,
  budget = 10,
) {
  const objects = 100 + 34 + 1;
  const durationUSD =
    (((objects * duration) / 1000) * 0.128 * 12.5) / 1_000_000;
  const reserved = durationUSD + (requests + messages) * 0.00035;
  if (
    requests > 2000 ||
    messages > 10000 ||
    bytes > 32 * 1024 * 1024 ||
    reserved >= budget / 2
  )
    throw Error("run budget");
}

export const concurrency = 6;
export type Plan = "paid" | "free";
export const runDuration = (plan: Plan) =>
  plan === "free" ? 6 * 60_000 : duration;

export function provision(plan: Plan = "paid") {
  return {
    plan,
    issuer: ed25519.keygen(),
    operator: ed25519.keygen(),
    until: Date.now() + runDuration(plan),
  };
}

export { stagingTarget };

export function rehearsal(origin: string, keys: ReturnType<typeof provision>) {
  stagingTarget(origin);
  let requests = 0;
  const headers = (
    path: string,
    index = "",
    arg = "",
    more: Record<string, string> = {},
  ) => {
    checkBudget(++requests + (path === "/remove" ? 0 : 100), 0, 0);
    if (Date.now() >= keys.until - (path === "/remove" ? 0 : 60_000))
      throw Error("run limit");
    const h = {
      "x-at": String(Date.now()),
      "x-slot-number": index,
      "x-argument": arg,
      ...more,
    };
    return {
      ...h,
      "x-run-proof": encode(
        ed25519.sign(proofBytes(path, new Headers(h)), keys.operator.secretKey),
      ),
    };
  };
  const post = (
    path: string,
    index = "",
    arg = "",
    more?: Record<string, string>,
    deadline?: AbortSignal,
  ) =>
    fetch(origin + path, {
      method: "POST",
      headers: headers(path, index, arg, more),
      redirect: "error",
      signal: deadline
        ? AbortSignal.any([deadline, AbortSignal.timeout(10000)])
        : AbortSignal.timeout(10000),
    });
  // Wrangler can announce a bound port before workerd accepts requests.
  // Only the side-effect-free probe can be retried during version cutover.
  async function ready(mode: "1" | "drain") {
    const live = origin.startsWith("https:");
    const end = performance.now() + (live ? 45000 : 20000);
    let consecutive = 0;
    do {
      // A single keep-alive connection can repeatedly reach the new
      // version while other connections still reach the previous Worker.
      const results = await Promise.all(
        Array.from({ length: live ? concurrency : 1 }, async () => {
          const response = await post("/ready", "", mode).catch(
            () => undefined,
          );
          await response?.body?.cancel();
          return response?.status === 204;
        }),
      );
      consecutive = results.every(Boolean) ? consecutive + 1 : 0;
      if (consecutive >= (live ? 3 : 1)) return;
      await delay(live ? 2000 : 200);
    } while (performance.now() < end);
    throw Error("staging version unavailable");
  }
  async function reserveFor(index: number, publicKey: string) {
    const { owner, roomId } = await syntheticSlot(
      encode(keys.issuer.publicKey),
      index,
    );
    const result = await issueHostTicket(
      {
        environment: "staging",
        currentHost: () => ({ owner, session: "synthetic" }),
        async reserve(_owner, _room, key) {
          const response = await post("/reserve", String(index), key);
          if (!response.ok)
            throw Error("reservation refused " + response.status);
          return (await response.json()) as ReservationResult;
        },
        sign: (message) => ed25519.sign(message, keys.issuer.secretKey),
      },
      roomId,
      publicKey,
    );
    if (result.status !== "issued") throw Error("ticket refused");
    const { slot, ticket } = result;
    const close = (signal: AbortSignal) =>
      post("/close", String(index), slot, undefined, signal);
    const remove = async () => {
      const attempt = () => post("/remove", String(index), slot);
      const response = await attempt();
      // The original slot fences this retry against a replacement. Never
      // treat a conflict as evidence that the first request succeeded.
      if (response.status !== 503) return response;
      await response.body?.cancel();
      await delay(500);
      return attempt();
    };
    const counters = async () => {
      const res = await post("/counters", String(index), slot);
      if (!res.ok) throw Error("meter unavailable");
      return (await res.json()) as {
        messages: number;
        bytes: number;
        unsettled: boolean;
      };
    };
    return { ticket, remove, close, roomId, slot, counters };
  }
  // Each synthetic room keeps its key, as a host keeps its room key: a removed room's ID binds again only to it.
  const pairs = new Map<number, ReturnType<typeof ed25519.keygen>>();
  async function reserve(index: number) {
    const pair = pairs.get(index) ?? ed25519.keygen();
    pairs.set(index, pair);
    const { ticket, ...receipt } = await reserveFor(
      index,
      encode(pair.publicKey),
    );
    const register = () =>
      post("/register", "", "", {
        authorization: "Bearer " + ticket,
        "x-zeros-room-proof": encode(
          ed25519.sign(registrationMessage(ticket), pair.secretKey),
        ),
      });
    return { ...receipt, register, pair };
  }
  return {
    origin,
    ready,
    headers,
    post,
    reserve,
    reserveFor,
    get requests() {
      return requests;
    },
  };
}
