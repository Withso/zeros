import { randomUUID } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { z } from "zod";
import { RemotePrincipalSchema } from "@zeros/protocol/remote-host";
import { deviceKey, encoded, uuid } from "@zeros/protocol/relay/credentials";
import type { VerifiedCliAccount } from "../../cli-account";

const scope = RemotePrincipalSchema.extend({ repositoryId: z.string().min(1).max(256) });
const model = z.string().min(1).max(256);
const provider = z.enum(["claude", "codex"]);
const selection = z.strictObject({ scope, provider, model, hostKey: deviceKey });
const choice = selection.extend({ remember: z.boolean().optional(), consent: z.literal("remote-provider-text"), organizationId: uuid, credentialId: uuid,
  credentialRevision: z.int().positive(), connectionRevision: z.int().positive() });
const receipt = z.strictObject({ id: uuid, consentId: uuid, expiresAt: z.int().positive() });
const turn = scope.extend({ grantId: uuid, turnId: uuid, provider, model, signature: encoded(64),
  prompt: z.string().min(1).refine(text => Buffer.byteLength(text) <= 4096) });
const result = z.strictObject({ ok: z.literal(true), text: z.string().min(1).max(16384) });
export const cloudGrant = selection.extend({ grantId: uuid, expiresAt: z.int().positive() });
const unavailable = () => new Error("Cloud provider unavailable");
// An installed host signs with the lease it received at startup. Only the
// parent can renew, after the previous forwarding channel is detached.
const forwarding = new WeakSet<object>();

/** The owner authorizes a specific saved login. Only the short-lived signed turn
 * capability is sent to the host. No provider secret or account token crosses IPC. */
export async function grantCloudText(account: VerifiedCliAccount, input: unknown, now = Date.now) {
  const { scope, hostKey, provider, model, ...consent } = choice.parse(input);
  const invoke = account.agentRequest;
  if (!invoke) throw unavailable();
  const { accountId, sessionId, loginSignal } = account;
  const revoked = new AbortController();
  const sameOwner = () => !loginSignal?.aborted && account.accountId === accountId && account.sessionId === sessionId;
  const current = () => {
    if (!sameOwner()) revoked.abort();
    return !revoked.signal.aborted;
  };
  function checked(value: unknown) {
    const parsed = receipt.safeParse(value);
    const at = now();
    if (!parsed.success || !current() || parsed.data.expiresAt <= at ||
        parsed.data.expiresAt > account.expiresAt || parsed.data.expiresAt > at + 300_000) throw unavailable();
    return parsed.data;
  }
  if (!current()) throw unavailable();
  const initial = checked(await invoke("approve", { ...scope, hostKey, provider, model, ...consent }));
  const { consentId } = initial;
  let lease = initial;
  const sent = new Set<string>();
  let used = 0;
  let active = 0;
  let renewing = false;
  const grant = () => cloudGrant.parse({ hostKey, provider, model, scope, grantId: lease.id, expiresAt: lease.expiresAt });
  const handle = {
    get grant() {
      if (!current()) throw unavailable();
      return grant();
    },
    // Only the signed-in owner may request renewal. A lost reply is
    // reconciled with a read of the same consent, never a second approval.
    async renew() {
      if (!consent.remember || !current() || forwarding.has(handle) || active || renewing || sent.size >= 64 ||
          (used < 4 && now() < lease.expiresAt)) throw unavailable();
      renewing = true;
      try {
        let reply: unknown;
        try { reply = await invoke("renew", { grantId: lease.id, consentId }, revoked.signal); }
        catch {
          if (!current()) throw unavailable();
          reply = await invoke("current", { consentId }, revoked.signal);
        }
        const next = checked(reply);
        if (next.consentId !== consentId || next.id === lease.id) throw unavailable();
        lease = next;
        used = 0;
        return grant();
      } finally {
        renewing = false;
      }
    },
    async revoke() {
      revoked.abort();
      if (!sameOwner()) throw unavailable();
      const reply = await invoke("revoke", { consentId });
      if (!sameOwner()) throw unavailable();
      z.strictObject({ ok: z.literal(true) }).parse(reply);
    },
    async turn(input: unknown, signal: AbortSignal) {
      const body = turn.parse(input);
      const stop = AbortSignal.any([signal, revoked.signal]);
      if (!current() || renewing || body.grantId !== lease.id || body.provider !== provider || body.model !== model ||
          Object.keys(scope).some(name => body[name as keyof typeof scope] !== scope[name as keyof typeof scope]) ||
          sent.has(body.turnId) || sent.size >= 64 || used >= 4 || stop.aborted || now() >= lease.expiresAt) throw unavailable();
      sent.add(body.turnId);
      used++;
      active++;
      try {
        const reply = await invoke("turn", body, stop);
        if (stop.aborted || !current() || now() >= lease.expiresAt) throw unavailable();
        return result.parse(reply);
      } finally {
        active--;
      }
    },
  };
  return handle;
}

const channel = "host-cloud-text";
const message = z.strictObject({ channel: z.literal(channel), id: uuid, request: turn });
const cancel = z.strictObject({ channel: z.literal(channel), id: uuid, cancel: z.literal(true) });

/** Parent side. Only messages from this specific child can use the approved login. */
export function forwardCloudText(child: ChildProcess, consent: Pick<Awaited<ReturnType<typeof grantCloudText>>, "turn">) {
  const active = new Map<string, AbortController>();
  function send(id: string, reply: unknown) {
    if (!child.connected) return;
    try { child.send({ channel, id, reply }, () => {}); } catch { /* disconnected */ }
  }
  const receive = (input: unknown) => {
    const stopped = cancel.safeParse(input);
    if (stopped.success) return active.get(stopped.data.id)?.abort();
    const parsed = message.safeParse(input);
    if (!parsed.success || active.has(parsed.data.id)) return;
    const { id, request } = parsed.data;
    if (active.size >= 4) return send(id, { ok: false });
    const abort = new AbortController();
    active.set(id, abort);
    const answer = (reply: unknown) => {
      active.delete(id);
      if (!abort.signal.aborted) send(id, reply);
    };
    void consent.turn(request, abort.signal).then(answer, () => answer({ ok: false }));
  };
  let closed = false;
  const stop = () => {
    if (closed) return;
    closed = true;
    forwarding.delete(consent);
    child.off("message", receive);
    child.off("disconnect", stop);
    for (const [id, request] of active) {
      if (request.signal.aborted) continue;
      request.abort();
      send(id, { ok: false });
    }
    active.clear();
  };
  if (!child.connected || forwarding.has(consent)) throw unavailable();
  forwarding.add(consent);
  child.on("message", receive);
  child.once("disconnect", stop);
  return stop;
}

export function requestCloudText(input: unknown, parent: AbortSignal) {
  // The owner can stop forwarding independently of the host process and its IPC channel.
  const signal = AbortSignal.any([parent, AbortSignal.timeout(90_000)]);
  const id = randomUUID();
  const frame = message.parse({ channel, id, request: input });
  signal.throwIfAborted();
  return new Promise<unknown>((resolve, reject) => {
    function finish(data?: unknown) {
      process.off("message", receive);
      process.off("disconnect", abort);
      signal.removeEventListener("abort", abort);
      if (data) resolve(data);
      else reject(unavailable());
    }
    function abort() {
      finish();
      if (process.connected) {
        try { process.send?.({ channel, id, cancel: true }, () => {}); } catch { /* disconnected */ }
      }
    }
    function receive(data: unknown) {
      const response = z.strictObject({ channel: z.literal(channel), id: z.literal(id), reply: z.unknown() }).safeParse(data);
      if (response.success) finish(result.safeParse(response.data.reply).data);
    }
    if (!process.connected || !process.send) return finish();
    process.on("message", receive);
    process.once("disconnect", abort);
    signal.addEventListener("abort", abort, { once: true });
    try { process.send(frame, error => { if (error) finish(); }); } catch { finish(); }
  });
}
