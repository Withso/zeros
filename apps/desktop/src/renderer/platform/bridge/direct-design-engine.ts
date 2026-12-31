// A cloud workspace's Design requests (direct-design-engine-v1). Its VM runs the
// desktop's own Design engine, so the Design tab sends it the same design.*
// requests it sends Local, on the workspace's direct Design socket. They never
// enter the relay, the control plane or another transport, and a failure is
// never retried elsewhere.
import { DESIGN_ENGINE_LIMITS, DesignEngineReplySchema, DesignEngineRequestSchema } from "@zeros/protocol/cloud-design-engine";
import type { CloudReadDialReply, CloudReadRelayReason } from "../../../../shared/cloud-reads";
import { recordCloudFileEdit } from "../../state/cloud-file-edit-activity";
import { nativeInvoke } from "../runtime";
import { cloudWorkspaceKey, parseCloudWorkspaceKey } from "./cloud-workspace-key";
import { cloudDesignOwner } from "./direct-design";

/** Design ops that change the checkout. Design traffic never passes the control plane, which stops a quiet VM 5 minutes
 * after its last recorded activity and counts only explicit edits (an open tab's reads and renders would hold an
 * unattended VM to its 12-hour cap), so these report as the code editor's edits do. */
const DESIGN_EDITS = new Set([
  "design.adoptDirectory", "design.asset.insert", "design.canvas.item.delete", "design.canvas.item.put",
  "design.canvas.update", "design.commit", "design.component.move", "design.directory.change", "design.frame.create", "design.frame.delete",
  "design.frame.duplicate", "design.frame.rename", "design.frames.move", "design.history.redo", "design.history.undo",
  "design.node.html", "design.node.styles", "design.node.text", "design.node.transfer", "design.page.create",
  "design.page.delete", "design.page.rename", "design.removeDirectory", "design.renameDirectory",
  "design.review.resolve", "design.save", "design.stage", "design.themes.update", "design.token.update",
  "design.transaction.apply", "design.unstage",
]);

export function isDesignEngineEdit(op: string): boolean {
  return DESIGN_EDITS.has(op);
}

type Owner = NonNullable<ReturnType<typeof cloudDesignOwner>>;
type Wire = Record<string, unknown>;
/** ready: the VM serves the engine; unavailable: its Design socket opened without it, or there is no owner;
 * failed: the socket did not open for this owner revision, until an explicit retry. */
export type CloudDesignEngineState = "connecting" | "ready" | "unavailable" | "failed";

/** What each workspace's VM last said it serves, for the dial revision it said it on. */
const engines = new Map<string, { revision: string; capabilities: ReadonlySet<string> | null }>();
const probes = new Map<string, Promise<void>>();
const failed = new Set<string>();
const listeners = new Set<() => void>();
const MAX_ENGINES = 32;

function remember(owner: Owner, engine: readonly string[] | undefined): void {
  const previous = engines.get(owner.workspaceId);
  const capabilities = engine ? new Set(engine) : null;
  if (previous?.revision === owner.revision && same(previous.capabilities, capabilities)) return;
  engines.delete(owner.workspaceId);
  engines.set(owner.workspaceId, { revision: owner.revision, capabilities });
  while (engines.size > MAX_ENGINES) engines.delete(engines.keys().next().value!);
  for (const listener of [...listeners]) listener();
}

function same(a: ReadonlySet<string> | null, b: ReadonlySet<string> | null): boolean {
  return a === b || (!!a && !!b && a.size === b.size && [...a].every(entry => b.has(entry)));
}

function known(key: string): { owner: Owner; capabilities: ReadonlySet<string> | null } | undefined {
  const owner = cloudDesignOwner(key);
  const engine = owner && engines.get(owner.workspaceId);
  return owner && engine?.revision === owner.revision ? { owner, capabilities: engine.capabilities } : undefined;
}

export function subscribeCloudDesignEngine(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The Design capabilities this checkout's VM serves; undefined until its Design socket opens for the current owner. */
export function cloudDesignEngineCapabilities(key: string): ReadonlySet<string> | undefined {
  return known(key)?.capabilities ?? undefined;
}

const probeKey = (owner: Owner) => JSON.stringify([owner.workspaceId, owner.revision]);

export function cloudDesignEngineState(key: string): CloudDesignEngineState {
  const owner = cloudDesignOwner(key);
  if (!owner) return "unavailable";
  const engine = known(key);
  if (engine) return engine.capabilities ? "ready" : "unavailable";
  return failed.has(probeKey(owner)) && !probes.has(probeKey(owner)) ? "failed" : "connecting";
}

/** Open the checkout's Design socket once per owner revision, to learn whether its VM serves the engine. Explicit only:
 * the visible Design tab calls it, never hover; a failed attempt waits for `retry`. */
export function connectCloudDesignEngine(key: string, retry = false): Promise<void> {
  const owner = cloudDesignOwner(key);
  if (!owner || known(key)) return Promise.resolve();
  const id = probeKey(owner);
  if (failed.has(id) && !retry) return Promise.resolve();
  let probe = probes.get(id);
  if (!probe) {
    failed.delete(id);
    probe = nativeInvoke<CloudReadDialReply>("cloud_design_dial", retry ? { ...owner, retry: true } : owner)
      .then(dial => { if (dial.open) remember(owner, dial.engine); else failed.add(id); }, () => { failed.add(id); })
      .finally(() => {
        probes.delete(id);
        while (failed.size > MAX_ENGINES) failed.delete(failed.values().next().value!);
        for (const listener of [...listeners]) listener();
      });
    probes.set(id, probe);
    for (const listener of [...listeners]) listener();
  }
  return probe;
}

/** Never sent: the socket was not open, was replaced or was renewing. One fresh dial may carry it. */
const UNSENT = new Set<CloudReadRelayReason>(["not_open", "instance", "expiring"]);

const pause = (ms: number, signal?: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  signal?.addEventListener("abort", done, { once: true });
});

/** Answer a desktop Design request for a cloud checkout as its Local engine would: a WORKSPACE_RESPONSE, or a
 * WORKSPACE_ERROR with the engine's code, message and remediation. */
export async function requestCloudDesignEngine(message: Wire, options: number | { timeoutMs?: number; signal?: AbortSignal } = 5000): Promise<Wire> {
  const op = String(message.op);
  const params = { ...(message.params as Wire) };
  const key = parseCloudWorkspaceKey(params.workspaceId);
  if (!key) throw new Error("Design unavailable for this workspace.");
  params.workspaceId = key.relativePath ? `${cloudWorkspaceKey(key)}/${key.relativePath}` : cloudWorkspaceKey(key);
  const timeoutMs = Math.min(DESIGN_ENGINE_LIMITS.timeoutMs, Math.max(1_000, typeof options === "number" ? options : options.timeoutMs ?? 5000));
  const signal = typeof options === "number" ? undefined : options.signal;
  const id = crypto.randomUUID();
  const frame = DesignEngineRequestSchema.parse({ type: "DESIGN_ENGINE_REQUEST", id, op, params });
  const raw = JSON.stringify(frame);
  if (raw.length * 3 > DESIGN_ENGINE_LIMITS.requestBytes && new TextEncoder().encode(raw).byteLength > DESIGN_ENGINE_LIMITS.requestBytes)
    throw new Error("This change is too large to send to the cloud workspace.");
  const until = performance.now() + timeoutMs;
  let left = timeoutMs;
  let sent: Owner | undefined;
  const abort = () => { if (sent) void nativeInvoke("cloud_design_cancel", { workspaceId: sent.workspaceId, id }).catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (let attempt = 0; ; ) {
      signal?.throwIfAborted();
      const owner = cloudDesignOwner(String(params.workspaceId));
      if (!owner) throw new Error("Design unavailable for this workspace.");
      const dial = await nativeInvoke<CloudReadDialReply>("cloud_design_dial", owner);
      if (dial.open) remember(owner, dial.engine);
      // Nothing was sent yet: a line that broke may open again within the time this request has anyway.
      else if (dial.again !== undefined && performance.now() + dial.again < until) {
        await pause(dial.again, signal);
        left = Math.max(1_000, Math.round(until - performance.now()));
        continue;
      }
      if (!dial.open || !dial.engine) throw new Error("Direct Design connection unavailable.");
      signal?.throwIfAborted();
      if (attempt === 0 && DESIGN_EDITS.has(op)) void recordCloudFileEdit(cloudWorkspaceKey(key));
      sent = owner;
      const reply = await nativeInvoke<Wire>("cloud_design_engine_request", { instanceId: dial.instanceId, frame, timeoutMs: left });
      if ("unavailable" in reply) {
        sent = undefined;
        // An edit on a line that broke may have arrived. A read may be asked again, and so may a transaction: the
        // engine knows its id and answers a second one without applying it.
        const lost = reply.unavailable === "closed" && (op === "design.transaction.apply" || !DESIGN_EDITS.has(op)) && performance.now() < until;
        if (lost || (attempt === 0 && UNSENT.has(reply.unavailable as CloudReadRelayReason))) {
          attempt++;
          left = Math.max(1_000, Math.round(until - performance.now()));
          continue;
        }
        signal?.throwIfAborted();
        throw new Error("Direct Design connection unavailable.");
      }
      const parsed = DesignEngineReplySchema.parse(reply);
      if (parsed.requestId !== id) throw new Error("Mismatched Design response.");
      // A reply never outlives its owner: a stop, wake, regeneration or account change while it ran discards it.
      if (cloudDesignOwner(String(params.workspaceId))?.revision !== owner.revision)
        throw new Error("Cloud connection changed while the request was running");
      return parsed.type === "DESIGN_ENGINE_ERROR"
        ? { type: "WORKSPACE_ERROR", requestId: id, op, code: parsed.code, message: parsed.message,
          ...(parsed.remediation ? { remediation: parsed.remediation } : {}) }
        : { type: "WORKSPACE_RESPONSE", requestId: id, op, result: parsed.result };
    }
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

export function resetCloudDesignEngineForTests(): void {
  engines.clear(); probes.clear(); failed.clear(); listeners.clear();
}
