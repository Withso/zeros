// The only compute provider cloud v2 uses. Every call is a direct Boat API
// request; there is no provider registry or adapter layer between them.
import { z } from "zod";
import { createHash, randomUUID } from "node:crypto";
import type { BoatApiClient } from "../cloud/boat-client.js";
import { CloudProviderError } from "./provider-error.js";

const SANDBOX_ID = /^bx_[a-z0-9]{4,32}$/;
const SNAPSHOT_NAME = /^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/;
/** Our own idle stop decides when to stop; Boat's lease is only a backstop. */
export const CLOUD_V2_LEASE_SECONDS = 24 * 60 * 60;

export type CloudV2CommandResult = { exitCode: number; stdout: string; timedOut: boolean };

/** Boat's command endpoint accepts at most about ten minutes per command. */
export const BOAT_MAX_COMMAND_SECONDS = 600;
const SNAPSHOT_SAVE_MS = 30 * 60_000;
const NamedSnapshot = z.object({ snapshot: z.object({ status: z.string() }).passthrough() }).passthrough();

export type BoatMachine =
  | { kind: "workspace" | "backup-copy" | "recovery"; workspaceId: string; organizationId: string }
  | { kind: "ready-copy" | "ready-copy-test" | "computer-build"; organizationId: string }
  | { kind: "base-build" };
export type CleanMachinePolicy = boolean | ReadonlySet<string>;

export function cleanMachineEnabled(policy: CleanMachinePolicy, machine: BoatMachine): boolean {
  return typeof policy === "boolean" ? policy : machine.kind !== "base-build" && policy.has(machine.organizationId.toLowerCase());
}

const DeletionId = z.string().regex(/^bdop_[a-f0-9]{32}$/);
const Deletion = z.object({
  id: DeletionId, kind: z.literal("sandbox"), targetId: z.string().regex(SANDBOX_ID),
  status: z.enum(["pending", "processing", "blocked", "completed"]),
  stage: z.enum(["removing", "waiting_for_uploads", "retrying", "completed"]).optional().catch(undefined),
  requestedAt: z.string().datetime({ offset: true }), completedAt: z.string().datetime({ offset: true }).nullable(),
  expectedBy: z.string().datetime({ offset: true }).nullish(),
}).refine(value => value.status === "completed" || value.completedAt === null);
export type BoatDeletion = z.infer<typeof Deletion>;
type RecordDeletion = (operation: BoatDeletion, machine: BoatMachine) => Promise<void>;

/** A successful DELETE removes the machine from Boat's lists immediately.
 * Track the later disk purge independently, even after the workspace goes. */
export async function deleteBoatMachine(compute: Pick<CloudV2Compute, "delete" | "recordDeletion">, sandboxId: string, machine: BoatMachine): Promise<void> {
  // Use the role at deletion. A recovered machine may now be a workspace machine.
  const operation = await compute.delete(sandboxId);
  if (operation) await compute.recordDeletion?.(operation, machine);
}

export type BoatCreateInput = BoatMachine & { key: string; requestedAt?: string; from?: string; name: string; env: Record<string, string> };
export type BoatForkInput = BoatMachine & { key: string; name?: string; ttlSeconds: number };

export function workspaceMachine(workspace: { id: string; organizationId: string }, kind: "workspace" | "backup-copy" | "recovery") {
  return { kind, workspaceId: workspace.id, organizationId: workspace.organizationId };
}

/** Allow only internal IDs, never names or environment contents. A fork gets its own labels. */
export function boatLabels(machine: BoatMachine, channel: string, requestKey?: string): Record<string, string> {
  return {
    "zeros-channel": channel, "zeros-kind": machine.kind,
    ...(requestKey ? { "zeros-request": createHash("sha256").update(requestKey).digest("hex") } : {}),
    ...("organizationId" in machine ? { "zeros-organization": machine.organizationId } : {}),
    ...("workspaceId" in machine ? { "zeros-workspace": machine.workspaceId } : {}),
  };
}

export interface CloudV2Compute {
  /** Present only when unattended starts need a fresh quote. */
  readonly freeStarts?: { allow(): Promise<boolean>; look?(): void };
  /** Idempotent per key: a retry after a lost reply returns the same sandbox. */
  /** From a named snapshot, or Boat's stock image without `from`. */
  create(input: BoatCreateInput): Promise<{ sandboxId: string }>;
  /** A new VM from another VM's disk, here an archived (stopped) one; the
   * source is not resumed. Idempotent per key, like create. Boat names every
   * fork "<source name> fork", whatever name is requested. */
  fork(sourceId: string, input: BoatForkInput): Promise<{ sandboxId: string }>;
  /** A sandbox's name and state, e.g. "archiving" until a stop completes, then "archived". A stopped
   * machine whose disk Boat has expired still reads archived, with snapshotAvailable false and
   * dataExpiredAt set; never compute that expiry from stoppedAt (Alpha, 2026-11-21). */
  inspect(sandboxId: string): Promise<BoatInspection>;
  /** Re-arms the lease to `ttlSeconds` (default CLOUD_V2_LEASE_SECONDS); harmless on a running machine. */
  resume(sandboxId: string, ttlSeconds?: number, size?: "large" | "default"): Promise<void>;
  label?(sandboxId: string, machine: BoatMachine): Promise<void>;
  /** Boat sets the deadline to now + ttl, without restarting the sandbox. */
  extendLease(sandboxId: string, ttlSeconds: number): Promise<void>;
  stop(sandboxId: string): Promise<void>;
  /** Succeeds when the sandbox is already gone. */
  delete(sandboxId: string): Promise<BoatDeletion | void>;
  recordDeletion?: RecordDeletion;
  exec(sandboxId: string, command: string, timeoutSeconds: number, signal?: AbortSignal): Promise<CloudV2CommandResult>;
  /** Runs past the per-command limit: starts a detached job, then polls it. */
  execLong(sandboxId: string, command: string, timeoutSeconds: number, input?: string, signal?: AbortSignal): Promise<CloudV2CommandResult>;
  /** Writes a text file as the machine's user over Boat's file endpoint, so its content is in no command. */
  writeFile?(sandboxId: string, path: string, content: string, signal?: AbortSignal): Promise<void>;
  /** Saves the sandbox's disk under a name and returns once it can deploy. */
  saveSnapshot(sandboxId: string, name: string): Promise<void>;
  deleteSnapshot(name: string): Promise<void>;
  /** Whether a named snapshot exists and can start a machine. Checked before
   * an organization is pointed at a snapshot it did not save itself. */
  snapshotExists?(name: string): Promise<boolean>;
  /** Three ways: present (ready), absent (an explicit 404) or unknown (any other status). Only absent proves it gone. */
  snapshotState?(name: string): Promise<"present" | "absent" | "unknown">;
  /** Every named snapshot this Boat account holds, with its billed allowance. Used for inventory and to confirm missing private bases. */
  listNamedSnapshots?(timeoutMs?: number): Promise<BoatNamedSnapshotList>;
  hostPort(sandboxId: string, input: { port: number; localhost: true; title: string; key?: string; signal?: AbortSignal }): Promise<{ url: string; token: string }>;
  /** A sandbox with exactly this name created at or after `since`, newest first. */
  findSandbox(name: string, since: Date): Promise<string | null>;
}

export type BoatNamedSnapshotList = {
  partial?: true;
  snapshots: { name: string; status: string; createdAt: string | null }[];
  /** Named snapshots are billed beyond `included`; `extra` is how many are billed now. */
  allowance: { included: number; used: number; extra: number; pricePerExtraMonthlyDollars: number | null } | null;
};
const count = z.number().int().nonnegative();
// Read on Alpha: { snapshots: [{ name, status, sourceSandboxId, snapshotId, type, createdAt, org }], allowance: { included, free,
// used, extra, pricePerExtraMonthlyDollars, pricePerExtraDailyDollars } }, with no expiry field and no paging.
const NamedSnapshots = z.object({
  snapshots: z.array(z.object({ name: z.string().max(256), status: z.string().max(64), createdAt: z.string().max(64).nullable().optional() }).passthrough()).max(10_000),
  allowance: z.object({ included: count, used: count, extra: count, pricePerExtraMonthlyDollars: z.number().nonnegative().optional() }).passthrough().optional().catch(undefined),
}).passthrough();
const Created = z.object({ sandbox: z.object({ id: z.string().regex(SANDBOX_ID) }).passthrough() }).passthrough();
const Forked = z.object({ sandbox: z.object({ id: z.string().regex(SANDBOX_ID) }).passthrough().optional(),
  sandboxId: z.string().regex(SANDBOX_ID).optional() }).passthrough();
const Inspected = z.object({ sandbox: z.object({ name: z.string().max(256).nullable().optional(), state: z.string().min(1).max(64),
  stoppedAt: z.string().datetime({ offset: true }).nullable().optional().catch(null),
  snapshotAvailable: z.boolean().optional().catch(undefined),
  dataExpiredAt: z.string().datetime({ offset: true }).nullable().optional().catch(null),
  // Its disk: whether it is hydrated, and the latest snapshot attempt of it.
  hydrated: z.boolean().optional().catch(undefined),
  lastSnapshotAttemptAt: z.string().datetime({ offset: true }).nullable().optional().catch(undefined),
  lastSnapshotStatus: z.string().max(32).nullable().optional().catch(undefined),
  // How far its restore is, and its last stop. Both only explain: another shape is left out, never an error.
  hydration: z.object({ phase: z.string().regex(/^[a-z_]{1,32}$/), percent: z.number().int() }).nullable().optional().catch(undefined),
  stop: z.object({ status: z.string().regex(/^[a-z_]{1,32}$/), requestedAt: z.string().datetime({ offset: true }).nullable().optional().catch(null) })
    .nullable().optional().catch(undefined) }).passthrough() }).passthrough();
/** What Boat says of a machine. `hydrated`, `snapshotAttemptAt` and `snapshotStatus` describe its disk: absent when
 * Boat did not say (boat-disk.ts then cannot tell). `hydration` is its restore's step and percentage, where Boat gives one. `stop` is its last
 * stop: pending, failing (its save failed and Boat tries again), completed, superseded or failed; `requestedAt` is when
 * Boat accepted it, by Boat's clock, null once it ended. */
export type BoatInspection = { cpus?: number; name: string | null; state: string; stoppedAt?: Date | null; snapshotAvailable?: boolean; dataExpiredAt?: Date | null;
  hydrated?: boolean; snapshotAttemptAt?: Date | null; snapshotStatus?: string | null; hydration?: string; stop?: { status: string; requestedAt: Date | null } };
// Only count evidence for the sandbox we asked about. Inconsistent or new
// formats leave the period provisional and never invalidate a disk read.
function reportedCpus(sandbox: Record<string, unknown>, id: string): number | undefined {
  if (sandbox.id !== id) return;
  const type = sandbox.type;
  const byType = type === "small" ? 2 : type === "default" ? 4 : type === "large" ? 8 : type === "xlarge" ? 16 : undefined;
  if (sandbox.vcpu === undefined) return byType;
  const cpus = sandbox.vcpu;
  if (typeof cpus !== "number" || ![2,4,8,16].includes(cpus) || (type !== undefined && byType !== cpus)) return;
  return cpus;
}

const LabelRead = z.object({ sandbox: z.object({ id: z.string(), labels: z.record(z.string(), z.string()) }) });
const RequestMatches = z.object({
  sandboxes: z.array(z.object({ id: z.string().regex(SANDBOX_ID), labels: z.record(z.string(), z.string()),
    name: z.string().nullish(), createdAt: z.string().optional() })),
  pageInfo: z.object({ hasMore: z.boolean(), nextCursor: z.string().nullish() }),
});
const Listed = z.object({
  sandboxes: z.array(z.object({ id: z.string(), name: z.string().nullable().optional(), createdAt: z.string() }).passthrough()),
  pageInfo: z.object({ nextCursor: z.string().nullable().optional(), hasMore: z.boolean() }).passthrough(),
}).passthrough();
/** Pages of 200 newest first; a lookup reads at most this many. */
const FIND_PAGES = 50;
const Command = z.object({
  exitCode: z.number().int().nullable().optional(),
  stdout: z.string().optional(),
  timedOut: z.boolean().optional(),
}).passthrough();

function notFound(error: unknown): boolean {
  const value = error as { code?: unknown; httpStatus?: unknown } | null;
  return typeof value === "object" && value !== null && (value.httpStatus === 404 || value.code === "provider_not_found");
}

/**
 * GET /limits quotes the next start. Boat has no per-request price ceiling.
 * Never share a zero between jobs. While one job checks or spends it, others
 * wait for their next sweep. A lost claim delays another check by at most 30s.
 * A person's start never waits here and invalidates even an in-flight quote.
 */
class FreeStarts {
  private until = 0;
  private generation = 0;
  private starting = 0;

  private reported?: string;
  private nextLook = 0;
  private filling = false;

  constructor(private readonly client: Pick<BoatApiClient, "request">, private readonly info: (line: string) => void,
    private readonly peopleWait: () => boolean) {}

  async allow(): Promise<boolean> {
    // People before our upkeep: a place that comes free is theirs.
    if (this.peopleWait()) return false;
    const now = Date.now();
    if (this.starting || now < this.until) return false;
    this.until = now + 30_000;
    const generation = ++this.generation;
    const quote = await this.limits();
    if (generation !== this.generation || Date.now() >= this.until) return false;
    const price = quote?.nextStartDollars;
    const kind = price === 0 ? "free" : price === null ? "would fail"
      : typeof price === "number" && Number.isFinite(price) && price > 0 ? "paid" : "not readable";
    if (kind !== this.reported) {
      this.reported = kind;
      this.info(`[cloud-v2] Boat next start: ${kind === "paid" ? `costs $${price}` : kind}`);
    }
    return kind === "free";
  }

  async start<T>(send: () => Promise<T>): Promise<T> {
    this.generation++;
    this.starting++;
    try { return await send(); }
    finally { this.starting--; this.until = 0; }
  }

  /** After a person's start, at most once a minute: only a start can fill Boat. */
  look(): void {
    if (Date.now() < this.nextLook) return;
    this.nextLook = Date.now() + 60_000;
    void this.limits();
  }

  /** One line when more than 70 % of Boat's places are taken, and the next only after it was less. */
  private async limits(): Promise<Record<string, unknown> | null> {
    const quote = await this.client.request("/limits", { method: "GET", timeoutMs: 3000 }).catch(() => null);
    const taken = quote?.activeSandboxes, places = quote?.maxActiveSandboxes;
    if (typeof taken === "number" && typeof places === "number" && places > 0) {
      const filling = taken / places > 0.7;
      if (filling && !this.filling) this.info(`[cloud-v2] Boat is filling up: ${taken} of ${places} places taken`);
      this.filling = filling;
    }
    return quote;
  }
}

export class BoatCloudV2Compute implements CloudV2Compute {
  readonly freeStarts?: FreeStarts;

  constructor(
    private readonly client: Pick<BoatApiClient, "request">,
    private readonly machineType = "default",
    private readonly sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
    private readonly settings: { channel: string; previewScope?: string; cleanMachines?: CleanMachinePolicy; largeMachines?: { has(org: string): boolean | Promise<boolean> };
      snapshotRefused?: (name: string) => Promise<void>;
      freeStartsOnly?: boolean; peopleWait?: () => boolean; info?: (line: string) => void; recordDeletion?: RecordDeletion; unclaimed?: (sandboxId: string) => Promise<boolean>; warn?: (message: string) => void } = { channel: "development" },
  ) {
    if (settings.freeStartsOnly) this.freeStarts = new FreeStarts(client, settings.info ?? console.info, settings.peopleWait ?? (() => false));
  }

  private start<T>(send: () => Promise<T>): Promise<T> {
    return this.freeStarts ? this.freeStarts.start(send) : send();
  }

  // Boat retries must reuse the same VM without sharing a receipt across preview leases.
  private idempotencyKey(key: string): string {
    const { previewScope } = this.settings;
    return previewScope ? createHash("sha256").update(`${previewScope}:${key}`).digest("hex") : key;
  }

  private async withSizeFallback<T>(size: string | undefined, send: (type: string | undefined, fallback: boolean) => Promise<T>): Promise<T> {
    try { return await send(size, false); }
    catch (error) {
      if (!(error instanceof CloudProviderError) || size !== "large" || error.code !== "provider_size_refused") throw error;
      (this.settings.warn ?? console.warn)("[cloud-v2] Boat refused large, retrying with the default size");
      return send(this.machineType, true);
    }
  }

  private async allocate(path: string, input: BoatCreateInput | BoatForkInput, body: Record<string, unknown>, copy: boolean) {
    const idempotencyKey = this.idempotencyKey(input.key);
    const labels = boatLabels(input, this.settings.previewScope ?? this.settings.channel, idempotencyKey);
    try {
      const large = !this.settings.previewScope && (input.kind === "workspace" || input.kind === "recovery") &&
        await this.settings.largeMachines?.has(input.organizationId.toLowerCase());
      return await this.withSizeFallback(large ? "large" : this.machineType, (type, fallback) => this.start(() => this.client.request(path, {
        method: "POST",
        // Boat can retain the refused body for two minutes. Only an explicit size
        // refusal permits this second key. Keep the original request label on both.
        idempotencyKey: fallback ? createHash("sha256").update(`default-size:${idempotencyKey}`).digest("hex") : idempotencyKey,
        body: {
          type, ...body, monitoring: false, labels,
          // Keep files written by an install script when starting from an existing disk.
          ...(cleanMachineEnabled(this.settings.cleanMachines ?? false, input) ? { noEnv: true, ...(copy ? { keepFiles: true } : {}) } : {}),
        },
      })));
    } catch (error) {
      if (!(error instanceof CloudProviderError) || error.code !== "provider_idempotency_conflict" || this.settings.previewScope) throw error;
      // A setting may have changed since a lost reply. A missing list entry never authorizes a new key.
      // Preserve the original conflict on lookup failure, including a 404, so callers cannot infer a refusal.
      const found = await this.previousRequest(input, labels).catch(() => null);
      if (!found) throw error;
      return { sandbox: { id: found } };
    }
  }

  private async previousRequest(input: BoatCreateInput | BoatForkInput, labels: Record<string, string>): Promise<string | null> {
    const candidates = async (filter: string) => {
      const result = RequestMatches.parse(await this.client.request(`/sandboxes?limit=2&${filter}`, { method: "GET" }));
      if (result.sandboxes.length > 1 || result.pageInfo.hasMore || result.pageInfo.nextCursor) {
        (this.settings.warn ?? console.warn)("[cloud-v2] multiple Boat machines matched one request, deferring");
        return null;
      }
      return result.sandboxes;
    };
    const matches = await candidates(`label=zeros-request%3D${labels["zeros-request"]}`);
    if (!matches) return null;
    const machine = matches[0];
    if (machine) return Object.entries(labels).every(([name, value]) => machine.labels[name] === value) ? machine.id : null;

    // Before labels, only a create had a distinct requested name. Sibling forks share one name.
    if ("ttlSeconds" in input || !input.requestedAt || !this.settings.unclaimed) return null;
    const legacy = (await candidates(`name=${encodeURIComponent(input.name)}`))?.[0];
    if (!legacy || legacy.name !== input.name || Object.keys(legacy.labels).length || !legacy.createdAt ||
        !(Date.parse(legacy.createdAt) > Date.parse(input.requestedAt))) return null;
    return await this.settings.unclaimed(legacy.id) ? legacy.id : null;
  }

  async create(input: BoatCreateInput) {
    if (input.from !== undefined && !SNAPSHOT_NAME.test(input.from)) throw new Error("Invalid Boat snapshot name");
    const reply = await this.allocate("/sandboxes", input, {
      ...(input.from ? { from: input.from } : {}), name: input.name, ttlSeconds: CLOUD_V2_LEASE_SECONDS, env: input.env,
    }, Boolean(input.from)).catch(error => {
      // A refused create is a reason to check the inventory. It is never itself a sighting.
      if (input.from && notFound(error)) void this.settings.snapshotRefused?.(input.from).catch(() => undefined);
      throw error;
    });
    return { sandboxId: Created.parse(reply).sandbox.id };
  }

  async fork(sourceId: string, input: BoatForkInput): Promise<{ sandboxId: string }> {
    const source = this.id(sourceId);
    if (!Number.isSafeInteger(input.ttlSeconds) || input.ttlSeconds <= 0 || input.ttlSeconds > CLOUD_V2_LEASE_SECONDS) throw new Error("Invalid Boat lease");
    const reply = await this.allocate(`/sandboxes/${source}/fork`, input, {
      ...(input.name ? { name: input.name } : {}), ttlSeconds: input.ttlSeconds, env: {},
    }, true);
    // A fork is an action receipt that names the new VM, not a ready VM.
    const forked = Forked.parse(reply), child = forked.sandbox?.id ?? forked.sandboxId;
    if (!child || child === source || (forked.sandbox && forked.sandboxId !== undefined && forked.sandboxId !== forked.sandbox.id))
      throw new CloudProviderError("provider_response_invalid", "Boat returned an invalid response", false);
    return { sandboxId: child };
  }

  async inspect(sandboxId: string): Promise<BoatInspection & { stoppedAt: Date | null }> {
    const { sandbox } = Inspected.parse(await this.client.request(`/sandboxes/${this.id(sandboxId)}`, { method: "GET" }));
    const cpus = reportedCpus(sandbox, sandboxId);
    return { name: sandbox.name ?? null, state: sandbox.state, ...(cpus ? { cpus } : {}), stoppedAt: sandbox.stoppedAt ? new Date(sandbox.stoppedAt) : null,
      ...(sandbox.snapshotAvailable !== undefined ? { snapshotAvailable: sandbox.snapshotAvailable } : {}),
      ...(sandbox.dataExpiredAt ? { dataExpiredAt: new Date(sandbox.dataExpiredAt) } : {}),
      ...(sandbox.hydrated !== undefined ? { hydrated: sandbox.hydrated } : {}),
      ...(sandbox.lastSnapshotAttemptAt !== undefined ? { snapshotAttemptAt: sandbox.lastSnapshotAttemptAt ? new Date(sandbox.lastSnapshotAttemptAt) : null } : {}),
      ...(sandbox.lastSnapshotStatus !== undefined ? { snapshotStatus: sandbox.lastSnapshotStatus } : {}),
      ...(sandbox.hydration ? { hydration: `${sandbox.hydration.phase}:${sandbox.hydration.percent}%` } : {}),
      ...(sandbox.stop ? { stop: { status: sandbox.stop.status, requestedAt: sandbox.stop.requestedAt ? new Date(sandbox.stop.requestedAt) : null } } : {}) };
  }

  async resume(sandboxId: string, ttlSeconds: number = CLOUD_V2_LEASE_SECONDS, size?: "large" | "default"): Promise<void> {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > CLOUD_V2_LEASE_SECONDS) throw new Error("Invalid Boat lease");
    const path = `/sandboxes/${this.id(sandboxId)}/resume`;
    const send = (type?: string) => this.start(() => this.client.request(path, { method: "POST", body: { ttlSeconds, ...(type ? { type } : {}) } }));
    if (!size || this.settings.previewScope) { await send(); return; }
    try { await this.withSizeFallback(size, send); }
    catch (error) {
      // A retry can find an already running VM. A smaller disk might also
      // not fit. In either case rearm the same machine without a size change.
      if (!(error instanceof CloudProviderError) || error.code !== "provider_resize_unavailable") throw error;
      await send();
    }
  }

  async label(sandboxId: string, machine: BoatMachine): Promise<void> {
    if (this.settings.previewScope) return;
    const path = `/sandboxes/${this.id(sandboxId)}`;
    // PATCH replaces all labels, so only backfill an explicitly unlabelled machine.
    const { sandbox } = LabelRead.parse(await this.client.request(path, { method: "GET" }));
    if (sandbox.id !== sandboxId || Object.keys(sandbox.labels).length) return;
    await this.client.request(path, { method: "PATCH", body: { labels: boatLabels(machine, this.settings.channel) } });
  }

  async extendLease(sandboxId: string, ttlSeconds: number): Promise<void> {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > CLOUD_V2_LEASE_SECONDS) throw new Error("Invalid Boat lease");
    await this.client.request(`/sandboxes/${this.id(sandboxId)}`, { method: "PATCH", body: { ttlSeconds } });
  }

  async hostPort(sandboxId: string, input: { port: number; localhost: true; title: string; key?: string; signal?: AbortSignal }): Promise<{ url: string; token: string }> {
    const id = this.id(sandboxId);
    if (!Number.isSafeInteger(input.port) || input.port < 1024 || input.port > 65535 || input.localhost !== true || input.title.length > 100 ||
        (input.key !== undefined && !/^[a-zA-Z0-9:._-]{1,200}$/.test(input.key)))
      throw new Error("Invalid private worker route");
    const raw = await this.client.request(`/sandboxes/${id}/host`, {
      method: "POST", idempotencyKey: input.key ?? `${id}:host:${input.port}`, body: { port: input.port, localhost: true, title: input.title },
      ...(input.signal ? { signal: input.signal } : {}),
    });
    try {
      const hosted = z.object({ url: z.string().max(16_384), access: z.literal("private"), isProtected: z.literal(true), localhost: z.literal(true) }).passthrough().parse(raw);
      const url = new URL(hosted.url), tokens = url.searchParams.getAll("_token"), token = tokens[0];
      // Exactly one token. Other parameters Boat adds (`_generation` since 2026-11-25) are dropped with the rest of the
      // URL: only the origin is kept, and the cookie authenticates without them. Refusing them failed every wake.
      if (url.protocol !== "https:" || !url.hostname.endsWith(`-${input.port}.on.boat.dev`) || url.username || url.password || url.hash ||
          url.port || url.pathname !== "/" || tokens.length !== 1 || !token || !/^[A-Za-z0-9._~+/=-]{16,8192}$/.test(token)) throw new Error();
      // Never retain a token-bearing URL, even transiently in workspace rows.
      return { url: url.origin, token };
    } catch { throw Object.assign(new Error("Invalid private worker route"), { code: "provider_route_invalid" }); }
  }

  async stop(sandboxId: string): Promise<void> {
    await this.client.request(`/sandboxes/${this.id(sandboxId)}/stop`, { method: "POST" });
  }

  async delete(sandboxId: string): Promise<BoatDeletion | void> {
    let reply: unknown;
    try {
      reply = await this.client.request(`/sandboxes/${this.id(sandboxId)}`, { method: "DELETE", confirmDelete: sandboxId });
    } catch (error) {
      if (!notFound(error)) throw error;
      return;
    }
    // Older replies and the preview gateway have no usable operation endpoint.
    if (this.settings.previewScope || !reply || typeof reply !== "object" || !("operation" in reply)) return;
    const parsed = Deletion.safeParse(reply.operation);
    if (parsed.success && parsed.data.targetId === sandboxId) return parsed.data;
    (this.settings.warn ?? console.warn)("[cloud-v2] invalid Boat deletion receipt");
  }

  async recordDeletion(operation: BoatDeletion, machine: BoatMachine): Promise<void> {
    try { await this.settings.recordDeletion?.(operation, machine); }
    catch {
      (this.settings.warn ?? console.warn)(`[cloud-v2] could not record Boat deletion operation=${operation.id} kind=${machine.kind}`);
    }
  }

  async deletionOperation(id: string, sandboxId: string): Promise<BoatDeletion | null> {
    if (this.settings.previewScope || !DeletionId.safeParse(id).success) throw new Error("Invalid Boat deletion operation");
    let reply: unknown;
    try { reply = await this.client.request(`/deletion-operations/${id}`, { method: "GET", timeoutMs: 8_000 }); }
    catch (error) { if (notFound(error)) return null; throw error; }
    const parsed = z.object({ operation: Deletion }).safeParse(reply);
    if (!parsed.success || parsed.data.operation.id !== id || parsed.data.operation.targetId !== sandboxId)
      throw new Error("Invalid Boat deletion status");
    return parsed.data.operation;
  }

  async exec(sandboxId: string, command: string, timeoutSeconds: number, signal?: AbortSignal): Promise<CloudV2CommandResult> {
    signal?.throwIfAborted();
    const reply = Command.parse(await this.client.request(`/sandboxes/${this.id(sandboxId)}/commands`, {
      method: "POST",
      body: { command, timeoutSeconds: Math.min(timeoutSeconds, BOAT_MAX_COMMAND_SECONDS) },
      timeoutMs: (Math.min(timeoutSeconds, BOAT_MAX_COMMAND_SECONDS) + 30) * 1000,
      ...(signal ? { signal } : {}),
    }));
    return { exitCode: reply.exitCode ?? -1, stdout: reply.stdout ?? "", timedOut: reply.timedOut === true };
  }

  async execLong(sandboxId: string, command: string, timeoutSeconds: number, input?: string, signal?: AbortSignal): Promise<CloudV2CommandResult> {
    signal?.throwIfAborted();
    if (input !== undefined) {
      if (Buffer.byteLength(input) > 64 * 1024) throw new Error("Command input is too large");
      // Boat's command API has no stdin field. Its authenticated file endpoint
      // keeps input out of shell argv (including base64-encoded argv). The VM
      // is one trust domain; the private file is unlinked before code executes.
      const directory = `/tmp/zeros-command-input-${randomUUID()}`, file = `${directory}/stdin`;
      const prepared = await this.exec(sandboxId, `umask 077; mkdir -m 700 -- '${directory}'`, 30, signal);
      if (prepared.exitCode !== 0 || prepared.timedOut) throw new Error("Command input could not be prepared");
      try {
        await this.writeFile(sandboxId, file, input, signal);
        return await this.execLong(sandboxId, `set -e; exec 3<'${file}'; rm -f -- '${file}'; ${command} <&3 3<&-`, timeoutSeconds, undefined, signal);
      } finally {
        await this.exec(sandboxId, `rm -f -- '${file}'; rmdir -- '${directory}'`, 30).catch(() => {});
      }
    }
    if (timeoutSeconds <= BOAT_MAX_COMMAND_SECONDS - 30) return this.exec(sandboxId, command, timeoutSeconds, signal);
    const job = `/tmp/zeros-job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    // The detached script records its own exit status, so it survives the
    // launching command's session ending.
    // The status file appears whole, so a poll never reads it half-written.
    const script = `(\n${command}\n)\necho $? > ${job}.exit.tmp && mv -f ${job}.exit.tmp ${job}.exit\n`;
    const encoded = Buffer.from(script, "utf8").toString("base64");
    const started = await this.exec(sandboxId,
      `printf %s '${encoded}' | base64 -d > ${job}.sh && { setsid nohup bash ${job}.sh > ${job}.log 2>&1 < /dev/null & } ; echo started`, 30, signal);
    if (started.exitCode !== 0) return started;
    const deadline = Date.now() + timeoutSeconds * 1000;
    // Many detached commands finish at once (a checkout that is already
    // there), so poll soon and back off to Boat's five-second cadence.
    for (let delay = 250; ; delay = Math.min(delay * 2, 5000)) {
      await this.sleep(delay);
      const poll = await this.exec(sandboxId, `if [ -f ${job}.exit ]; then cat ${job}.exit; else echo running; fi`, 30, signal);
      const state = poll.stdout.trim();
      // Only a recorded status ends the job. A poll that timed out, failed or
      // read nothing on a busy VM says nothing, so polling continues.
      if (/^\d+$/.test(state)) {
        const output = await this.exec(sandboxId, `tail -c 262144 ${job}.log; rm -f ${job}.sh ${job}.exit ${job}.exit.tmp ${job}.log`, 30, signal);
        return { exitCode: Number(state), stdout: output.stdout, timedOut: false };
      }
      if (Date.now() >= deadline) {
        await this.exec(sandboxId, `pkill -f ${job}.sh || true`, 30).catch(() => {});
        return { exitCode: -1, stdout: "", timedOut: true };
      }
    }
  }

  async writeFile(sandboxId: string, path: string, content: string, signal?: AbortSignal): Promise<void> {
    const written = await this.client.request(`/sandboxes/${this.id(sandboxId)}/files`, {
      method: "PUT", body: { path, content, encoding: "utf8" }, ...(signal ? { signal } : {}),
    });
    if (!z.object({ success: z.literal(true) }).safeParse(written).success) throw new Error("Command input could not be delivered");
  }

  /** Boat answers the save at once and finishes it in the background. */
  async saveSnapshot(sandboxId: string, name: string): Promise<void> {
    if (!SNAPSHOT_NAME.test(name)) throw new Error("Invalid Boat snapshot name");
    let joiningSave = false;
    try {
      await this.client.request("/saved-snapshots", { method: "POST", body: { sandboxId: this.id(sandboxId), name } });
    } catch (error) {
      if (!(error instanceof CloudProviderError) || error.code !== "computer_snapshot_save_in_progress") throw error;
      joiningSave = true;
    }
    for (const deadline = Date.now() + SNAPSHOT_SAVE_MS; Date.now() < deadline;) {
      const { snapshot } = NamedSnapshot.parse(await this.client.request(`/saved-snapshots/${name}`, { method: "GET" }));
      // A name can be reused. Joining an existing save must never publish another builder's disk.
      if (snapshot.status === "failed" || (joiningSave && snapshot.status === "ready" && (snapshot.name !== name || snapshot.sourceSandboxId !== sandboxId)))
        throw Object.assign(new Error("snapshot save failed"), { code: "computer_snapshot_failed" });
      if (snapshot.status === "ready") return;
      await this.sleep(5000);
    }
    throw Object.assign(new Error("snapshot save timed out"), { code: "computer_snapshot_timeout" });
  }

  async snapshotExists(name: string): Promise<boolean> {
    return await this.snapshotState(name) === "present";
  }

  async snapshotState(name: string): Promise<"present" | "absent" | "unknown"> {
    if (!SNAPSHOT_NAME.test(name)) throw new Error("Invalid Boat snapshot name");
    try {
      return NamedSnapshot.parse(await this.client.request(`/saved-snapshots/${name}`, { method: "GET" })).snapshot.status === "ready" ? "present" : "unknown";
    } catch (error) {
      if (notFound(error)) return "absent";
      throw error;
    }
  }

  async listNamedSnapshots(timeoutMs?: number): Promise<BoatNamedSnapshotList> {
    const listed = NamedSnapshots.parse(await this.client.request("/saved-snapshots", { method: "GET", ...(timeoutMs ? { timeoutMs } : {}) }));
    return {
      ...(listed.partial || listed.hasMore || listed.nextCursor || listed.pageInfo || listed.truncated ||
        listed.snapshots.some(s => !SNAPSHOT_NAME.test(s.name) || !s.status.trim()) ? { partial: true as const } : {}),
      snapshots: listed.snapshots.map(snapshot => ({ name: snapshot.name, status: snapshot.status, createdAt: snapshot.createdAt ?? null })),
      allowance: listed.allowance ? { included: listed.allowance.included, used: listed.allowance.used, extra: listed.allowance.extra,
        pricePerExtraMonthlyDollars: listed.allowance.pricePerExtraMonthlyDollars ?? null } : null,
    };
  }

  async deleteSnapshot(name: string): Promise<void> {
    if (!SNAPSHOT_NAME.test(name)) throw new Error("Invalid Boat snapshot name");
    try {
      await this.client.request(`/saved-snapshots/${name}`, { method: "DELETE", confirmDelete: name });
    } catch (error) {
      if (!notFound(error)) throw error;
    }
  }

  async findSandbox(name: string, since: Date): Promise<string | null> {
    let cursor: string | null | undefined;
    for (let page = 0; page < FIND_PAGES; page++) {
      const listed = Listed.parse(await this.client.request(`/sandboxes?limit=200&sort=desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, { method: "GET" }));
      for (const sandbox of listed.sandboxes) {
        if (Date.parse(sandbox.createdAt) < since.getTime()) return null;
        if (sandbox.name === name && SANDBOX_ID.test(sandbox.id)) return sandbox.id;
      }
      if (!listed.pageInfo.hasMore || !listed.pageInfo.nextCursor) return null;
      cursor = listed.pageInfo.nextCursor;
    }
    throw Object.assign(new Error("sandbox lookup too long"), { code: "provider_request_failed" });
  }

  private id(sandboxId: string): string {
    if (!SANDBOX_ID.test(sandboxId)) throw new Error("Invalid Boat sandbox id");
    return sandboxId;
  }
}
