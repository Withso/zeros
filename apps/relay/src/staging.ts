// Separate entry point for disposable runs only. The ordinary Worker has no
// operator routes. Each run gets two fresh public keys and a fixed deadline.
import relay, { type Bindings } from "./index";
import { Directory as Routes, empty } from "./access";
import { validId, verify } from "./ticket";
import { duration, proofBytes, rooms, syntheticSlot } from "./staging-proof";
import { Room as BaseRoom } from "./room";
import type { Ledger } from "./meter";
export { OwnerRooms } from "./index";

export class Room extends BaseRoom {
  closeSlot(slot: string) {
    if (this.ctx.storage.kv.get<{ slot: string }>("binding")?.slot !== slot)
      return false;
    this.closeAll("paused");
    return true;
  }
  counters(slot: string) {
    const kv = this.ctx.storage.kv;
    const state = kv.get<Ledger>("usage");
    if (!state || kv.get<{ slot: string }>("binding")?.slot !== slot)
      return null;
    return {
      messages: state.messages,
      bytes: state.bytes,
      unsettled: state.reservedMessages > 0,
    };
  }
}

export class Directory extends Routes {
  paused() {
    return this.closed() && !this.policy().enabled;
  }
  freeze() {
    this.ctx.storage.kv.put("closed", true);
  }
  closed() {
    return this.ctx.storage.kv.get("closed") === true;
  }
}

type Run = {
  RUN_KEY: string;
  PROOF_HOST?: string;
  PROOF_CONTROLLER?: string;
  ROOMS: DurableObjectNamespace<Room>;
  DIRECTORY: DurableObjectNamespace<Directory>;
} & Bindings;
// The two test machines can sign only their own traffic for this run.
// Neither gets the operator key, ticket issuer or deployment credentials.
function authorized(env: Run, path: string, headers: Headers) {
  const signature = headers.get("x-run-proof") ?? "";
  const message = proofBytes(path, headers);
  const {
    PROOF_HOST: host,
    PROOF_CONTROLLER: controller,
    RUN_KEY: operator,
    TICKET_PUBLIC_KEY: issuer,
  } = env;
  if (host !== undefined || controller !== undefined) {
    if (
      !host ||
      !controller ||
      new Set([host, controller, operator, issuer]).size !== 4
    )
      return false;
  }
  const participant =
    path === "/host" || path === "/register"
      ? env.PROOF_HOST
      : path === "/stream" || path === "/certificate"
        ? env.PROOF_CONTROLLER
        : undefined;
  return verify(participant ?? env.RUN_KEY, signature, message);
}

export default {
  async fetch(req: Request, env: Run) {
    const { pathname, search } = new URL(req.url);
    const draining =
      env.ENABLED === "drain" &&
      ["/remove", "/counters", "/close", "/ready"].includes(pathname);
    const now = Date.now();
    const until = Number(env.RUN_UNTIL);
    if (
      env.ENVIRONMENT !== "staging" ||
      (!draining && env.ENABLED !== "1") ||
      !Number.isSafeInteger(until) ||
      until <= now ||
      until > now + duration ||
      env.RUN_KEY === env.TICKET_PUBLIC_KEY
    )
      return empty(503);
    const h = req.headers;
    const at = Number(h.get("x-at"));
    if (
      search ||
      !Number.isSafeInteger(at) ||
      at > now + 5000 ||
      at <= now - 30_000 ||
      !authorized(env, pathname, h)
    )
      return empty(401);
    try {
      const gate = env.DIRECTORY.getByName("staging:" + env.TICKET_PUBLIC_KEY);
      if (pathname === "/ready" && req.method === "POST") {
        if (h.get("x-argument") !== env.ENABLED) return empty(409);
        // A Worker may be reachable before its Durable Object bindings.
        return empty((await gate.closed()) && !draining ? 503 : 204);
      }
      if (
        ["/register", "/host", "/stream", "/certificate"].includes(pathname)
      ) {
        if (await gate.closed()) return empty(503);
        return await relay.fetch(req, env);
      }
      if (req.method !== "POST") return empty(404);
      if (pathname === "/freeze" || pathname === "/pause") {
        await gate.freeze();
        if (pathname === "/pause") await gate.setEnabled(false);
        return empty(204);
      }
      const index = Number(h.get("x-slot-number"));
      if (
        String(index) !== h.get("x-slot-number") ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= (env.PROOF_HOST ? 1 : rooms)
      )
        return empty(400);
      const { owner, roomId } = await syntheticSlot(
        env.TICKET_PUBLIC_KEY,
        index,
      );
      const argument = h.get("x-argument") ?? "";
      if (pathname === "/close" && validId(argument, 16)) {
        if (!(await gate.paused())) return empty(409);
        const closed = await env.ROOMS.getByName(roomId).closeSlot(argument);
        return empty(closed ? 204 : 409);
      }
      if (pathname === "/counters" && validId(argument, 16)) {
        const data = await env.ROOMS.getByName(roomId).counters(argument);
        return data
          ? Response.json(data, { headers: { "Cache-Control": "no-store" } })
          : empty(404);
      }
      const ledger = env.OWNERS.getByName(owner);
      if (pathname === "/remove" && validId(argument, 16))
        return empty(
          (await ledger.remove(owner, roomId, argument)) === "removed" ? 204 : 409,
        );
      if (pathname !== "/reserve" || !validId(argument, 32)) return empty(400);
      if (await gate.closed()) return empty(503);
      return Response.json(await ledger.reserve(owner, roomId, argument), {
        headers: { "Cache-Control": "no-store" },
      });
    } catch {
      return empty(503);
    }
  },
} satisfies ExportedHandler<Run>;
