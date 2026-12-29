import { duration as stagingDuration } from "./staging-proof";
import { advance, address, flow, type Flow } from "./flow";
import {
  buckets,
  counted,
  elapsed,
  hostBulk,
  initialLedger,
  lifetime,
  charge,
  reachedDaily,
  openMeter,
  settle,
  spend,
  untilReset,
  type Devices,
  type Progress,
  type Ledger,
} from "./meter";
import { DurableObject } from "cloudflare:workers";
import {
  day,
  directory,
  empty,
  exact,
  validPass,
  type Pass,
  type Policy,
} from "./access";
import type { Bindings } from "./index";
import { encode, validId, decode, type Reservation } from "./ticket";

type Binding = Reservation & {
  epoch: number;
  lastUse: number;
  retiring: boolean;
  deadline?: number;
};
type PassState = {
  scope: Pass["scope"];
  exp: number;
  revoked: boolean;
  opens: number;
  attempts: number[];
  replacements?: number[];
  upgrades?: number[];
  verifiedUntil?: number;
  /** A recovery pass's own epoch: it may come from before the room was registered again. */
  epoch?: number;
};
/** Whether a presented pass is the one stored: other scopes belong to this registration's epoch, a recovery pass to its own. */
const current = (p: PassState, pass: { epoch: number }, r: { epoch: number }) =>
  p.scope === "recovery" ? p.epoch === pass.epoch : pass.epoch === r.epoch;
/** Recovery and re-entry passes only introduce a device: an hourly budget, never an admitted session. */
const introduces = (scope: Pass["scope"]) => scope === "reentry" || scope === "recovery";
type Base = { slot: string; policy: number; epoch: number };
type Host = Base & {
  role: "host";
  /** Absent if this connection keeps the original daily close. */
  slow?: boolean;
  nonce: string;
  published: number;
  manyPasses?: true;
  unanswered?: number;
  since: number;
  progress: Progress;
  rates: ReturnType<typeof buckets>;
  /** Asked for `split-rates`: it may pace to its own buckets. */
  split?: true;
  /** The host asked for recovery passes, so it can restore them and accept their streams. */
  recovery?: true;
  /** Asked for `many` where the Relay serves many: what it may send grows with its devices. */
  devices?: Devices;
};
type Client = Base & {
  role: "client";
  pace?: true;
  hostNonce: string;
  ended?: boolean;
  flow: Flow;
  passId: string;
  scope: Pass["scope"];
  stream: string;
  generation: number;
  until: number;
  stage: "pending" | "pairing" | "admitted";
  /** This socket's own buckets. Attachments from before they existed have none until their next record. */
  rates?: ReturnType<typeof buckets>;
  /** Asked for `split-rates`: it may pace to its own buckets and is told `quota-daily`. */
  split?: true;
  /** Asked for `many` where the Relay serves many: it is told `full`. */
  many?: true;
};
type Attachment = Host | Client;
type Certificate = Record<string, unknown> & { generation: number; notAfter: number };
const minute = 60_000;
/** Passes a room holds at once. Revoked recovery passes, kept until they expire, have their own limit. */
const passLimit = 256;
const revokedLimit = 256;
const expandedLimit = 4000;
type PassCount = { live: number; revoked: number; next: number; reentry: number };
/** Devices connected at once, those still at their handshake, and what all of them try in a minute. */
const usual = { admitted: 4, pending: 4, attempts: 30 }, many = { admitted: 32, pending: 16, attempts: 120 };
const recent = (times: number[], now: number, span = minute) =>
  times.filter((t) => t > now - span);
const send = (ws: WebSocket, value: unknown) => ws.send(JSON.stringify(value));
function meta(ws: WebSocket): Attachment {
  return ws.deserializeAttachment();
}
function end(ws: WebSocket, code: string, detail: Record<string, number> = {}) {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    send(ws, { kind: "relay-notice", code, ...detail });
  } finally {
    ws.close(4000, code);
  }
}
export class Room extends DurableObject<Bindings> {
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(
      new WebSocketRequestResponsePair("ping", "pong"),
    );
  }
  private stale(ws: WebSocket) {
    const last =
      this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() ??
      (meta(ws) as Host).since;
    return !Number.isFinite(last) || Date.now() - last > 90000;
  }
  protected now() {
    return Date.now();
  }
  private get kv() {
    return this.ctx.storage.kv;
  }
  private binding() {
    return this.kv.get<Binding>("binding");
  }
  private pass(id: string) {
    return this.kv.get<PassState>("pass:" + id);
  }
  private sockets(tag?: string) {
    return this.ctx
      .getWebSockets(tag)
      .filter((ws) => ws.readyState === WebSocket.OPEN);
  }
  private host() {
    return this.sockets("host")[0];
  }
  private clients() {
    return this.sockets("client");
  }
  private admitted() {
    return this.clients().filter((ws) => (meta(ws) as Client).stage === "admitted").length;
  }
  /** The room remembers what its computer can serve: the devices also try while that is away. */
  private most() {
    return this.env.MANY_DEVICES === "1" && this.kv.get("many") ? many : usual;
  }
  private allPasses() {
    return Array.from(this.kv.list<PassState>({ prefix: "pass:" }));
  }
  /**
   * Drops expired passes and revoked ones of other scopes, and counts the rest. A revoked recovery pass
   * stays until it expires, so its host cannot restore it again; those are kept apart, earliest expiry first.
   */
  private sweep(now: number) {
    let live = 0, next = Number.MAX_SAFE_INTEGER, reentry = 0;
    const revoked: [string, number][] = [];
    for (const [id, p] of this.allPasses()) {
      if (p.exp <= now || (p.revoked && p.scope !== "recovery")) this.kv.delete(id);
      else {
        next = Math.min(next, p.exp);
        if (p.revoked) revoked.push([id, p.exp]);
        else {
          live++;
          if (p.scope === "reentry") reentry = Math.max(reentry, p.exp);
        }
      }
    }
    const count = { live, revoked: revoked.length, next, reentry };
    if (this.env.MANY_PASSES === "1") this.kv.put("pass-count", count);
    else this.kv.delete("pass-count");
    return { live, count, revoked: revoked.sort((a, b) => a[1] - b[1]) };
  }

  /** In the same storage transaction as the pass. Rebuild after a switch, at expiry and before refusing. */
  private addPass(id: string, pass: PassState, now: number) {
    return this.ctx.storage.transactionSync(() => {
      if (this.env.MANY_PASSES === "1") {
        let count = this.kv.get<PassCount>("pass-count");
        if (!count || count.next <= now || count.live >= expandedLimit) count = this.sweep(now).count;
        if (count.live >= expandedLimit) return false;
        count.live++;
        count.next = Math.min(count.next, pass.exp);
        if (pass.scope === "reentry") count.reentry = Math.max(count.reentry, pass.exp);
        this.kv.put("pass-count", count);
      } else if (this.sweep(now).live >= passLimit) return false;
      this.kv.put("pass:" + id, pass);
      return true;
    });
  }

  private removePass(id: string, now: number, revoke: boolean) {
    this.ctx.storage.transactionSync(() => {
      const p = this.pass(id);
      const expanded = this.env.MANY_PASSES === "1";
      if (expanded && p?.revoked && p.exp > now) return; // a lost acknowledgement
      const keep = revoke && p?.scope === "recovery" && !p.revoked && p.exp > now;
      if (keep) {
        if (!expanded) {
          const { revoked } = this.sweep(now);
          for (const [key] of revoked.slice(0, Math.max(0, revoked.length - revokedLimit + 1))) this.kv.delete(key);
        }
        this.kv.put("pass:" + id, { scope: p.scope, epoch: p.epoch, exp: p.exp, opens: p.opens, attempts: [], revoked: true });
      } else this.kv.delete("pass:" + id);
      if (!expanded) return this.kv.delete("pass-count");
      if (!p) return;
      const count = this.kv.get<PassCount>("pass-count");
      // Marking a recovery pass revoked keeps its expiry. Deleting a boundary needs a new minimum or maximum.
      if (count && count.next > now && (keep ? count.revoked < expandedLimit
        : p.exp !== count.next && (p.scope !== "reentry" || p.exp !== count.reentry))) {
        count.live--;
        if (keep) count.revoked++;
        this.kv.put("pass-count", count);
        return;
      }
      const { revoked } = this.sweep(now);
      if (revoked.length > expandedLimit) {
        for (const [key] of revoked.slice(0, revoked.length - expandedLimit)) this.kv.delete(key);
        this.sweep(now);
      }
    });
  }
  private lease?: Policy & { until: number };
  private async policy() {
    const now = this.now();
    if (this.lease && now < this.lease.until) return this.lease;
    const current = await directory(this.env).policy();
    this.lease = { ...current, until: now + minute };
    if (
      !current.enabled ||
      !current.budgetAvailable ||
      this.now() >= this.lease.until
    )
      throw new Error("paused");
    return current;
  }

  bindRoom(r: Reservation) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!this.ctx.id.equals(this.env.ROOMS.idFromName(r.roomId)))
        return "conflict" as const;
      const existing = this.binding();
      if (
        existing &&
        (existing.owner !== r.owner ||
          existing.slot !== r.slot ||
          existing.roomKey !== r.roomKey ||
          existing.retiring)
      )
        return "conflict" as const;
      if (!existing) {
        // Persist the deadline so a later deploy cannot extend an old run.
        const deadline = this.env.ENVIRONMENT === "staging"
          ? Number(this.env.RUN_UNTIL) : undefined;
        if (deadline !== undefined &&
            (!Number.isSafeInteger(deadline) || deadline <= this.now() ||
             deadline > this.now() + stagingDuration))
          throw new Error("invalid run window");
        const epoch = crypto.getRandomValues(new Uint32Array(1))[0] || 1;
        this.kv.put("usage", initialLedger(this.now()));
        this.kv.put("binding", {
          ...r,
          epoch,
          lastUse: this.now(),
          retiring: false,
          deadline,
        });
      }
      await this.schedule();
      const publication = await directory(this.env).add(r.roomId, {
        roomKey: r.roomKey,
        slot: r.slot,
      });
      if (publication === "conflict") {
        // Another room key held this ID before it was removed.
        if (existing) throw new Error("route conflict");
        await this.ctx.storage.deleteAll();
        return "conflict" as const;
      }
      if (publication === "unpublished") {
        // No route was published. Undo only this attempt's fresh binding
        // and alarm. Never erase existing state on a retry or RPC error.
        if (existing) throw new Error("paused");
        await this.ctx.storage.deleteAll();
        return "unpublished" as const;
      }
      return "bound" as const;
    });
  }

  removeIfOwned(owner: string, slot: string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const r = this.binding();
      if (!r || r.owner !== owner || r.slot !== slot) return "absent" as const;
      this.kv.put("binding", { ...r, retiring: true });
      this.closeAll("pass-revoked");
      // Keep a short retry scheduled through both remote route removal and
      // local erasure. At our compatibility date SQLite deleteAll atomically
      // removes the alarm too. A failed erase leaves the room recoverable.
      await this.ctx.storage.setAlarm(this.now() + minute);
      await directory(this.env).remove(r.roomId, slot);
      await this.ctx.storage.deleteAll();
      return "removed" as const;
    });
  }
  /** Bound to the life of this room, including host reconnections and hibernation. */
  totals(owner: string, slot: string) {
    const room = this.binding();
    if (!room || room.retiring || room.owner !== owner || room.slot !== slot) return null;
    const host = this.host(), row = this.usage();
    // A closing socket can still settle its reservation. Wait for it rather than report the whole block.
    if (!host && row.reservedMessages) return null;
    let counterId = this.kv.get<string>("counterId");
    if (!counterId) {
      counterId = encode(crypto.getRandomValues(new Uint8Array(16)));
      this.kv.put("counterId", counterId);
    }
    return { counterId, ...lifetime(row, host ? (meta(host) as Host).progress : undefined) };
  }

  private usage() {
    const ledger = this.kv.get<Ledger>("usage");
    if (!ledger) throw Error("missing ledger");
    return ledger;
  }
  private settleHost(ws: WebSocket) {
    try {
      const a = meta(ws) as Host;
      if (this.kv.get("live") !== a.nonce) return;
      settle(this.usage(), a.progress, (next) => this.kv.put("usage", next));
      this.kv.put("rates", a.rates);
      this.kv.delete("live");
    } catch {
      // Preserve the outstanding reservation. A new host accounts for its
      // full value, even when the closing socket lost its progress.
    }
  }
  protected closeAll(reason: string) {
    const host = this.host();
    if (host) this.settleHost(host);
    for (const socket of this.sockets()) end(socket, reason);
  }
  private retention(r: Binding) {
    let deadline = r.lastUse + 30 * day;
    const count = this.env.MANY_PASSES === "1" && this.kv.get<PassCount>("pass-count");
    if (count) return Math.min(Math.max(deadline, count.reentry), r.deadline ?? Infinity);
    for (const [, p] of this.allPasses())
      if (p.scope === "reentry" && !p.revoked)
        deadline = Math.max(deadline, p.exp);
    return Math.min(deadline, r.deadline ?? Infinity);
  }
  private pace(host: WebSocket, h: Host, slow: boolean, now: number) {
    h.slow = slow;
    host.serializeAttachment(h);
    const notice = { kind: "pace", slow, ...(slow && { resetIn: untilReset(now) }) };
    send(host, notice);
    for (const client of this.clients()) if ((meta(client) as Client).pace) send(client, notice);
  }

  private async schedule() {
    const r = this.binding();
    if (!r || r.retiring) return;
    let next = this.retention(r);
    const host = this.host(), now = this.now();
    if (host && (meta(host) as Host).slow) next = Math.min(next, now + untilReset(now));
    for (const ws of this.clients())
      next = Math.min(next, (meta(ws) as Client).until);
    if ((await this.ctx.storage.getAlarm()) !== next)
      await this.ctx.storage.setAlarm(next);
  }
  async alarm() {
    const r = this.binding();
    if (!r) return;
    const now = this.now();
    const host = this.host(), h = host && meta(host) as Host;
    if (host && h?.slow && !reachedDaily(this.usage(), h.progress, now)) this.pace(host, h, false, now);
    for (const ws of this.clients())
      if ((meta(ws) as Client).until <= now) end(ws, "pass-expired");
    if (!r.retiring && now < (r.deadline ?? Infinity) && now >= this.retention(r) && this.host()) {
      this.kv.put("binding", { ...r, lastUse: now });
      return this.schedule();
    }
    if (!r.retiring && now < this.retention(r)) return this.schedule();
    // Do not hold the event gate across the callback into removeIfOwned.
    this.kv.put("binding", { ...r, retiring: true });
    await this.ctx.storage.setAlarm(now + minute);
    await this.env.OWNERS.getByName(r.owner).remove(r.owner, r.roomId, r.slot);
  }

  fetch(req: Request) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const r = this.binding();
      if (!r || r.retiring || this.now() >= (r.deadline ?? Infinity) || r.slot !== req.headers.get("X-Slot"))
        return empty(401);
      let policy: Policy;
      try {
        policy = await this.policy();
      } catch {
        this.closeAll("paused");
        return empty(503);
      }
      if (!policy.enabled || !policy.budgetAvailable) return empty(503);
      for (const ws of this.sockets())
        if (meta(ws).policy !== policy.epoch) end(ws, "paused");
      const path = new URL(req.url).pathname;
      const proof = JSON.parse(req.headers.get("X-Proof")!);
      // Only a peer that asks gets the extra field and close code: older peers parse room messages strictly.
      // The Worker forwards only the features this path honours, already parsed.
      const asked = new Set(req.headers.get("X-Relay-Features")?.split(",") ?? []);
      const split = asked.has("split-rates") ? { split: true as const } : {};
      const now = this.now();
      const serves = this.env.MANY_DEVICES === "1" && asked.has("many");
      const base = { slot: r.slot, policy: policy.epoch, epoch: r.epoch };
      if (path === "/certificate") {
        const p = this.pass(proof.passId);
        if (
          !p ||
          p.revoked ||
          !current(p, proof, r) ||
          p.exp <= now ||
          proof.exp !== p.exp ||
          proof.scope !== p.scope
        )
          return empty(403);
        const cert = this.kv.get<Certificate>("certificate");
        return cert && cert.notAfter > now
          ? Response.json(cert, { headers: { "Cache-Control": "no-store" } })
          : empty(404);
      }
      // The host counts apart, and a device once its pass is accepted.
      const attempt = (name: "attempts" | "hostAttempts", most: number) => {
        const times = recent(this.kv.get<number[]>(name) ?? [], now);
        if (times.length >= most) return false;
        this.kv.put(name, [...times, now]);
        return true;
      };
      let attachment: Attachment;
      if (path === "/host") {
        if (!attempt("hostAttempts", usual.attempts)) return empty(429);
        const seen = (
          this.kv.get<{ at: number; nonce: string }[]>("seen") ?? []
        ).filter((x) => x.at > now - 30_000);
        if (
          proof.at <= now - 30000 ||
          seen.some((x) => x.nonce === proof.nonce)
        )
          return empty(401);
        this.kv.put("seen", [...seen, { at: proof.at, nonce: proof.nonce }]);
        this.closeAll("replaced");
        const progress = openMeter(this.usage(), now, (next) =>
          this.kv.put("usage", next),
        );
        const rates = this.kv.get("live")
          ? buckets(now, true)
          : (this.kv.get<Host["rates"]>("rates") ?? buckets(now));
        const nonce = crypto.randomUUID();
        this.kv.put("live", nonce);
        // An older computer loses everybody when too many are connected, so it has to say that it can serve them.
        if (serves !== !!this.kv.get("many")) {
          if (serves) this.kv.put("many", true);
          else this.kv.delete("many");
        }
        attachment = {
          ...base,
          role: "host",
          nonce,
          published: 0,
          ...(this.env.MANY_PASSES === "1" && asked.has("many-passes") && { manyPasses: true as const }),
          since: Date.now(),
          progress,
          rates,
          ...split,
          ...(this.env.SLOW_AFTER_DAILY === "1" && asked.has("slow") && { slow: reachedDaily(this.usage(), progress, now) }),
          ...(asked.has("recovery") ? { recovery: true as const } : {}),
          ...(serves && { devices: { since: now, most: 0, before: 0 } }),
        };
      } else {
        const pass = proof as Pass;
        const p = this.pass(pass.passId);
        if (
          !p ||
          p.revoked ||
          !current(p, pass, r) ||
          p.exp <= now ||
          p.exp !== pass.exp ||
          p.scope !== pass.scope
        )
          return empty(403);
        const window = recent(p.upgrades ?? [], now);
        if (window.length >= 10 || !attempt("attempts", this.most().attempts)) return empty(429);
        p.upgrades = [...window, now];
        this.kv.put("pass:" + pass.passId, p);
        const currentHost = this.host();
        if (!currentHost || this.stale(currentHost)) {
          const code = currentHost ? "host-stale" : "host-offline";
          if (currentHost) this.closeAll(code);
          return new Response(null, {
            status: 503,
            headers: { "X-Relay-Notice": code },
          });
        }
        // A host that did not ask for recovery passes could not read such a stream.
        if (p.scope === "recovery" && !(meta(currentHost) as Host).recovery) return empty(403);
        const clients = this.clients();
        const duplicate = clients.find(
          (ws) => (meta(ws) as Client).passId === pass.passId,
        );
        const attempts = recent(
          p.attempts,
          now,
          introduces(p.scope) ? 60 * minute : minute,
        );
        if (attempts.length >= (introduces(p.scope) ? 6 : 10))
          return empty(429);
        if (p.scope === "pairing" && p.opens >= 4) return empty(403);
        if (duplicate && p.scope !== "session") return empty(409);
        if (
          clients.filter(
            (ws) =>
              ws !== duplicate && (meta(ws) as Client).stage === "pending",
          ).length >= this.most().pending
        )
          return empty(429);
        if (duplicate) {
          p.replacements = [
            ...recent(p.replacements ?? [], now, 10 * minute),
            now,
          ];
          if (p.replacements.length > 3) {
            this.removePass(pass.passId, now, false);
            this.closeStream(duplicate, "pass-revoked");
            return empty(403);
          }
          this.closeStream(duplicate, "replaced");
        }
        this.kv.put("pass:" + pass.passId, {
          ...p,
          opens: p.opens + 1,
          attempts: [...attempts, now],
        });
        attachment = {
          ...base,
          role: "client",
          ...(asked.has("slow") && { pace: true as const }),
          hostNonce: (meta(this.host()) as Host).nonce,
          flow: flow(),
          passId: pass.passId,
          scope: p.scope,
          stream: encode(crypto.getRandomValues(new Uint8Array(8))),
          generation: p.opens + 1,
          stage: "pending",
          until: Math.min(p.exp, now + 15000),
          // Full, unlike a replaced host's: a client's first record is its handshake.
          rates: buckets(now),
          ...split,
          ...(serves && { many: true as const }),
        };
      }
      const [peer, ws] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(ws, [attachment.role]);
      ws.serializeAttachment(attachment);
      this.kv.put("binding", { ...r, lastUse: now });
      const rates = attachment.split ? { rates: "split" } : {};
      const slow = attachment.role === "host" ? attachment.slow : attachment.pace && (meta(this.host()!) as Host).slow;
      const pace = slow ? { slow: true, resetIn: untilReset(now) } : {};
      if (attachment.role === "host") {
        const granted = [...(attachment.recovery ? ["recovery"] : []), ...(attachment.devices ? ["many"] : []),
          ...(attachment.manyPasses ? ["many-passes"] : [])];
        send(ws, { kind: "ready", epoch: r.epoch, challenge: attachment.nonce, ...rates, ...pace,
          ...(granted.length ? { features: granted } : {}) });
      } else {
        const { stream, generation, passId, scope } = attachment;
        send(this.host()!, {
          kind: "stream",
          stream,
          generation,
          passId,
          scope,
        });
        send(ws, { kind: "stream", stream, generation, ...rates, ...pace });
      }
      await this.schedule();
      return new Response(null, { status: 101, webSocket: peer });
    });
  }

  /** `clientCode` replaces `code` for the client only, as for one that cannot read a newer code. */
  private closeStream(ws: WebSocket, code: string, clientCode = code) {
    const state = meta(ws) as Client;
    const { stream, generation } = state;
    ws.serializeAttachment({ ...state, ended: true });
    end(ws, clientCode, clientCode === "quota-daily" ? { resetIn: untilReset(this.now()) } : {});
    const host = this.host();
    if (host && state.hostNonce === (meta(host) as Host).nonce)
      send(host, { kind: "ended", stream, generation, code });
  }
  private async command(ws: WebSocket, r: Binding, data: string, host: Host) {
    if (data.length > 1024) throw new Error("invalid");
    const input = JSON.parse(data);
    const now = this.now();
    if (
      (input.kind === "admitted" ||
        input.kind === "pairing-verified" ||
        input.kind === "ended") &&
      exact(input, ["kind", "stream", "generation"])
    ) {
      const clients = this.clients();
      const client = clients.find((w) => {
        const c = meta(w) as Client;
        return c.stream === input.stream && c.generation === input.generation;
      });
      if (!client) return;
      const a = meta(client) as Client;
      if (input.kind === "ended") {
        end(client, "ended");
        return;
      }
      const p = this.pass(a.passId);
      if (
        !p ||
        p.revoked ||
        !Number.isSafeInteger(a.until) ||
        a.epoch !== r.epoch ||
        p.scope !== a.scope ||
        p.opens !== a.generation ||
        a.hostNonce !== this.kv.get("live") ||
        a.until <= now ||
        p.exp <= now ||
        a.stage !== "pending" ||
        a.flow.handshakes !== 2
      )
        return this.closeStream(client, "paused");
      const pairing = input.kind === "pairing-verified";
      const stage = pairing ? "pairing" : "admitted";
      const others = clients.filter((w) => (meta(w) as Client).stage === stage).length;
      if (a.scope !== (pairing ? "pairing" : "session"))
        return this.closeStream(client, "quota");
      if (others >= (pairing ? 1 : this.most().admitted))
        return this.closeStream(client, "quota", !pairing && a.many ? "full" : "quota");
      if (pairing) {
        p.verifiedUntil ??= Math.min(now + 6 * minute, p.exp);
        if (p.verifiedUntil <= now)
          return this.closeStream(client, "pass-expired");
        this.kv.put("pass:" + a.passId, p);
        a.flow.client.bytes = 0;
        a.flow.host.bytes = 0;
      }
      a.stage = stage;
      a.until = p.verifiedUntil ?? Math.min(p.exp, now + day);
      client.serializeAttachment(a);
      if (!pairing && host.devices) {
        host.devices = counted(host.devices, others + 1, now);
        ws.serializeAttachment(host);
      }
      if (pairing && host.manyPasses && this.env.MANY_PASSES === "1") {
        // Only the computer can distinguish a new device from one it already knows.
        const count = this.kv.get<PassCount>("pass-count");
        const livePasses = count && count.next > now ? count.live
          : this.ctx.storage.transactionSync(() => this.sweep(now).live);
        send(ws, { ...input, livePasses });
      } else send(ws, input);
    } else if (input.kind === "publish" && exact(input, ["kind", "sequence", "salt", "pass"])) {
      const pass = input.pass;
      if (!validPass(pass, r.roomId, r.roomKey, now) || pass.epoch !== r.epoch)
        throw new Error("invalid");
      // A signed pass alone cannot be published again after deletion. Bind
      // its id to this host socket and a strictly increasing publication.
      if (!Number.isSafeInteger(host.published) || host.published < 0 ||
          !Number.isSafeInteger(input.sequence) || Number(input.sequence) <= host.published ||
          typeof input.salt !== "string" || !validId(input.salt, 16)) throw new Error("stale publication");
      const message = ["zeros.relay.v1/publish", host.nonce, input.sequence, input.salt].join("\0");
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(message));
      if (pass.passId !== encode(new Uint8Array(digest, 0, 16)) || this.pass(pass.passId))
        throw new Error("invalid publication");
      host.published = Number(input.sequence);
      ws.serializeAttachment(host);
      if (!this.addPass(pass.passId, {
        exp: pass.exp, scope: pass.scope, opens: 0, attempts: [], revoked: false,
        ...(pass.scope === "recovery" ? { epoch: pass.epoch } : {}),
      }, now)) {
        if (this.env.MANY_PASSES !== "1") throw new Error("limit");
        if (host.manyPasses) return send(ws, { kind: "publish-refused", passId: pass.passId });
        // Older connectors retain an unanswered publication in one of 32 places until reconnect.
        host.unanswered = (host.unanswered ?? 0) + 1;
        ws.serializeAttachment(host);
        if (host.unanswered >= 16) this.closeAll("paused");
        return;
      }
      send(ws, { kind: "published", passId: pass.passId });
    } else if (input.kind === "restore" && exact(input, ["kind", "pass"]) && host.recovery) {
      // After the room was registered again, its host brings back each recovery pass it still honours. Only
      // recovery passes cross registrations, and only this way; every other scope stays bound to its publication.
      // A well-formed pass the room won't take is refused by name and the host stays connected, so one stale
      // pass doesn't end its other streams.
      const pass = input.pass;
      if (!exact(pass, ["roomId", "passId", "exp", "scope", "epoch", "signature"]) ||
          typeof pass.passId !== "string" || !validId(pass.passId, 16))
        throw new Error("invalid");
      const refuse = (reason: "expired" | "invalid" | "conflict" | "revoked" | "limit") =>
        send(ws, { kind: "restore-refused", passId: pass.passId, reason });
      if (typeof pass.exp === "number" && Number.isSafeInteger(pass.exp) && pass.exp <= now) return refuse("expired");
      if (!validPass(pass, r.roomId, r.roomKey, now) || pass.scope !== "recovery" || pass.epoch === r.epoch)
        return refuse("invalid");
      const stored = this.pass(pass.passId);
      if (stored) {
        // A host that reconnects restores again; the same pass is acknowledged once more.
        if (stored.scope !== "recovery" || stored.epoch !== pass.epoch || stored.exp !== pass.exp)
          return refuse("conflict");
        if (stored.revoked) return refuse("revoked");
      } else {
        if (!this.addPass(pass.passId, {
          exp: pass.exp, scope: "recovery", epoch: pass.epoch, opens: 0, attempts: [], revoked: false,
        }, now)) return refuse("limit");
      }
      send(ws, { kind: "restored", passId: pass.passId });
    } else if (
      input.kind === "revoke" &&
      exact(input, ["kind", "passId"]) &&
      typeof input.passId === "string" &&
      validId(input.passId, 16)
    ) {
      this.removePass(input.passId, now, true);
      for (const client of this.clients())
        if ((meta(client) as Client).passId === input.passId)
          end(client, "pass-revoked");
      send(ws, { kind: "revoked", passId: input.passId });
    } else if (
      input.kind === "certificate" &&
      exact(input, ["kind", "certificate"])
    ) {
      const c = input.certificate as Record<string, unknown>;
      if (
        !exact(c, [
          "roomId",
          "environment",
          "relayKey",
          "generation",
          "notBefore",
          "notAfter",
          "signature",
        ]) ||
        c.roomId !== r.roomId ||
        c.environment !== this.env.ENVIRONMENT ||
        !validId(c.relayKey as string, 32) ||
        typeof c.signature !== "string" ||
        decode(c.signature, 64).length !== 64
      )
        throw new Error("invalid");
      const { generation, notBefore, notAfter } = c as Record<string, number>;
      const previous = this.kv.get<Certificate>("certificate");
      if (
        !Number.isSafeInteger(generation) ||
        generation < 0 ||
        generation > 0xffffffff ||
        !Number.isSafeInteger(notBefore) ||
        !Number.isSafeInteger(notAfter) ||
        notBefore > now ||
        notAfter <= now ||
        notAfter - notBefore > 120 * day ||
        (previous && generation < previous.generation)
      )
        throw new Error("invalid");
      // A restarted connector may have missed the original acknowledgement.
      // Accept the exact same signed fields without another write.
      if (previous && previous.generation === generation) {
        if (Object.keys(c).some((key) => c[key] !== previous[key]))
          throw new Error("conflicting certificate");
      } else this.kv.put("certificate", c);
      send(ws, { kind: "stored", generation });
    } else throw new Error("invalid");
  }
  private forward(
    ws: WebSocket,
    a: Attachment,
    packet: ArrayBuffer,
    now: number,
  ) {
    const host = this.host();
    if (!host) return end(ws, "host-offline");
    if (this.stale(host)) return this.closeAll("host-stale");
    const route = address(packet);
    const client =
      a.role === "client"
        ? ws
        : this.clients().find((w) => {
            const c = meta(w) as Client;
            return (
              c.stream === route?.stream && c.generation === route.generation
            );
          });
    if (!route && a.role === "host") return this.closeAll("paused");
    if (!client) return;
    const c = meta(client) as Client;
    const h = meta(host) as Host;
    if (
      c.hostNonce !== h.nonce ||
      c.epoch !== h.epoch ||
      h.nonce !== this.kv.get("live") ||
      !route ||
      c.stream !== route.stream ||
      c.generation !== route.generation ||
      c.policy !== h.policy ||
      c.slot !== h.slot
    )
      return this.closeStream(client, "paused");
    const p = this.pass(c.passId);
    if (!p || p.revoked) return this.closeStream(client, "pass-revoked");
    if (
      !Number.isSafeInteger(c.until) ||
      c.until > p.exp ||
      p.scope !== c.scope ||
      p.opens !== c.generation ||
      (c.stage !== "pending" &&
        !(c.stage === "admitted" && p.scope === "session") &&
        !(
          c.stage === "pairing" &&
          p.scope === "pairing" &&
          p.verifiedUntil === c.until
        ))
    )
      throw Error("invalid attachment");
    if (now >= p.exp || now >= c.until)
      return this.closeStream(client, "pass-expired");
    const lane = advance(c.flow, a.role, c.stage, packet);
    // Each socket spends its own buckets: a client's records never use up the host's, nor another client's.
    const rates = a.role === "client" ? (c.rates ??= buckets(now)) : h.rates;
    const grows = a.role === "host" && lane === "bulk" && h.devices;
    if (grows && elapsed(grows, now)) h.devices = counted(grows, this.admitted(), now);
    const limit = grows ? hostBulk(Math.max(h.devices!.most, h.devices!.before)) : undefined;
    if (!lane || !spend(rates[lane], lane, now, packet.byteLength, limit))
      return this.closeStream(client, "quota");
    // Only an opted-in host can keep the room open. Older clients never receive a new notice.
    const enabled = h.slow !== undefined && this.env.SLOW_AFTER_DAILY === "1";
    let ledger = this.usage();
    if (!charge(ledger, h.progress, now, packet.byteLength, next => {
      this.kv.put("usage", next);
      ledger = next;
    }, enabled)) return this.closeStream(client, "quota-daily", c.split ? "quota-daily" : "quota");
    const slow = enabled && reachedDaily(ledger, h.progress, now);
    const changed = slow !== !!h.slow;
    if (changed) this.pace(host, h, slow, now);
    else host.serializeAttachment(h);
    client.serializeAttachment(c);
    (a.role === "client" ? host : client).send(packet);
    if (changed) return this.schedule();
  }
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer) {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      try {
        const policy = await this.policy();
        const a = meta(ws),
          r = this.binding();
        if (
          !r ||
          r.retiring ||
          this.now() >= (r.deadline ?? Infinity) ||
          !policy.enabled ||
          !policy.budgetAvailable ||
          a.policy !== policy.epoch ||
          a.epoch !== r.epoch ||
          a.slot !== r.slot
        )
          throw new Error("paused");
        if (a.role === "host" && a.nonce !== this.kv.get("live"))
          return end(ws, "replaced");
        if (typeof data !== "string")
          return await this.forward(ws, a, data, this.now());
        if (a.role !== "host") return this.closeStream(ws, "paused");
        if (
          data.length > 1024 ||
          !spend(
            a.rates.control,
            "control",
            this.now(),
            new TextEncoder().encode(data).length,
          )
        )
          return this.closeAll("quota");
        ws.serializeAttachment(a);
        await this.command(ws, r, data, a);
        await this.schedule();
      } catch {
        this.closeAll("paused");
      }
    });
  }
  webSocketClose(ws: WebSocket) {
    const a = meta(ws);
    if (a?.role === "host" && this.kv.get("live") === a.nonce) {
      this.settleHost(ws);
      for (const client of this.clients()) end(client, "host-offline");
      const r = this.binding();
      if (r && !r.retiring)
        this.kv.put("binding", { ...r, lastUse: this.now() });
    }
    if (
      a?.role === "client" &&
      !a.ended &&
      this.host() &&
      a.hostNonce === this.kv.get("live") &&
      a.slot === this.binding()?.slot
    )
      send(this.host()!, {
        kind: "ended",
        stream: a.stream,
        generation: a.generation,
      });
    return this.schedule();
  }
  webSocketError(ws: WebSocket) {
    return this.webSocketClose(ws);
  }
}
