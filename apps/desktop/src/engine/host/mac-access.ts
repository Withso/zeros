import { randomUUID } from "node:crypto";
import { MacRefusedError } from "../../../shared/mac-access";
import { z } from "zod";
import { listProjects } from "../db/projects";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { listUnreachableMac, readMacDevices, readMacHostId, releaseMacRoom, startMacServing } from "./mac-serving";
import { MacWorkspaces } from "./mac-workspaces";
import { CredentialTripwire } from "./credential-tripwire";
import { MachineRemovedError } from "./named-room";
import { RelayRetry } from "./relay-retry";
import type { RemoteServing } from "../serving-power";
import type { MacDevices } from "./mac-devices";

const configuration = z.strictObject({
  account: z.uuid(), origin: z.string().regex(/^https:\/\/zeros-relay-staging\.[a-z0-9-]+\.workers\.dev$/),
  base: z.url({ protocol: /^https$/ }).max(2048),
  selection: z.union([z.literal("all"), z.array(z.uuid()).max(1000)]),
  pressed: z.literal(true).optional(),
});
const result = z.strictObject({ status: z.int(), data: z.unknown(), code: z.string().optional() });
const command = z.strictObject({ type: z.literal("host.macAccess"), id: z.uuid(), account: z.uuid(), config: configuration.nullable() });
const devicesOf = z.strictObject({ type: z.literal("host.macDevices"), id: z.uuid(), account: z.uuid(), remove: z.union([z.uuid(), z.literal("all")]).optional() });
const answer = z.strictObject({ type: z.literal("host.macAnswer"), id: z.uuid(), result });
type Configuration = z.infer<typeof configuration>;
type Write = (line: string) => void;
type Session = Awaited<ReturnType<typeof startMacServing>>;
type Receipt = z.infer<typeof result>;
/** Less than the app waits for the switch, which a removal still running holds back. */
const RELEASE_MS = 10_000;
/** A connector that ends sooner after it came online waits longer each time. */
const STEADY_MS = 60_000;
const sameProfile = (a: Configuration, b: Configuration) => a.account === b.account && a.base === b.base && a.origin === b.origin;

export class MacAccess {
  private running?: { abort: AbortController; config: Configuration; serving: Promise<Session>; opened: Promise<(remove?: string) => MacDevices> };
  /** What was switched on, from its first start until somebody ends it. */
  private kept?: { config: Configuration; retry: RelayRetry; timer?: NodeJS.Timeout };
  /** The switch is on, however its first start went. */
  private asked = false;
  private unlist?: () => void;
  /** Its owner removed this Mac, and its pairings here have not ended yet. */
  private removed?: string;
  private readonly hosts = new Map<string, string>();
  // One engine can serve each account's Mac many times as access changes.
  private readonly recoveredHosts = new Set<string>();
  private releasing?: { abort: AbortController; done: Promise<void> };
  private turn = 0;
  private write?: Write;
  private readonly requests = new Map<string, (reply: Receipt) => void>();

  constructor(private readonly profile: { data: string; profileKey: Buffer; ports: LocalEnginePorts; changed?(remote: RemoteServing): void },
    private readonly start = startMacServing, private readonly release = releaseMacRoom,
    private readonly list = listUnreachableMac, private readonly hostId = readMacHostId, private readonly readDevices = readMacDevices) {}

  get active() { return !!this.running && !this.running.abort.signal.aborted; }

  private report() {
    this.profile.changed?.(this.active || this.kept ? "on" : this.asked ? "asked" : "off");
  }

  private request(account: string, path: string, body: unknown): Promise<Receipt> {
    return this.active ? this.ask(account, path, body) : Promise.reject(new Error("No signed-in desktop"));
  }

  /** Names whose Mac it is for: somebody else may have signed in meanwhile. */
  private ask(account: string, path: string, body: unknown): Promise<Receipt> {
    if (!this.write) return Promise.reject(new Error("No signed-in desktop"));
    const write = this.write, id = randomUUID();
    return new Promise<Receipt>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error("No desktop answer"));
      }, 20_000);
      this.requests.set(id, reply => {
        clearTimeout(timeout);
        this.requests.delete(id);
        resolve(reply);
      });
      try { write(JSON.stringify({ type: "engine.macRequest", id, account, path, body }) + "\n"); }
      catch { this.requests.get(id)?.({ status: 503, data: null }); }
    });
  }

  /** Without a session while a connector that ended by itself is not back yet. */
  async configure(config: Configuration, write: Write): Promise<Session | undefined> {
    if (this.releasing) {
      // A removal still on its way could take the room reserved now.
      const { turn } = this;
      await this.releasing.done;
      if (turn !== this.turn) throw new Error("Switched off again");
    }
    // Only whoever is signed in can be reached.
    if (this.running && this.running.config.account !== config.account) await this.end();
    const existing = this.running;
    if (existing) {
      if (!sameProfile(config, existing.config)) throw new Error("Another profile is serving");
      this.write = write;
      existing.config.selection = config.selection;
      try {
        const host = await existing.serving;
        await host.ready;
        existing.abort.signal.throwIfAborted();
        host.refresh();
        return host;
      } catch (error) {
        if (this.kept?.config !== existing.config) throw error;
        return undefined;
      }
    }
    if (this.kept && sameProfile(config, this.kept.config)) {
      this.write = write;
      this.kept.config.selection = config.selection;
      return undefined;
    }
    this.forget();
    this.write = write;
    this.asked = true;
    return this.serve({ ...config });
  }

  private async serve(config: Configuration): Promise<Session> {
    const abort = new AbortController();
    let opened!: (devices: (remove?: string) => MacDevices) => void;
    const own = { config, abort, opened: new Promise<(remove?: string) => MacDevices>(resolve => { opened = resolve; }), serving: Promise.resolve().then(() => this.start({
      ...this.profile, recoveredHosts: this.recoveredHosts, signal: abort.signal, accountId: config.account, base: config.base, origin: config.origin,
      projects: () => config.selection === "all" ? "all" : new Set(config.selection), pressed: config.pressed === true,
      removed: () => this.wasRemoved(config),
      opened, devicesChanged: () => this.tellDevices(config.account),
      request: (path, body) => this.request(config.account, path, body),
    })) };
    this.running = own;
    this.report();
    const ended = (since?: number) => {
      if (this.running === own) this.running = undefined;
      if (abort.signal.aborted) return;
      abort.abort();
      if (this.kept?.config === config) {
        this.again(since !== undefined && performance.now() - since >= STEADY_MS);
        this.tellDevices(config.account);
      }
      this.report();
    };
    try {
      const host = await own.serving;
      const over = () => ended(host.reachableSince());
      void host.ended.then(over, over);
      await host.ready;
      abort.signal.throwIfAborted();
      if (this.kept?.config !== config) this.kept = { config, retry: new RelayRetry() };
      delete config.pressed;
      this.removed = undefined;
      this.hosts.set(config.account, host.hostId);
      return host;
    } catch (error) {
      if (error instanceof MachineRemovedError) this.wasRemoved(config);
      ended();
      throw error;
    }
  }

  /** Nobody reaches it from here on. Main then writes down that it is off, and says so back. */
  private wasRemoved(config: Configuration) {
    if (this.running?.config !== config) return;
    this.removed = config.account;
    this.asked = false;
    this.forget();
    this.running.abort.abort();
    this.report();
    try { this.write?.(JSON.stringify({ type: "engine.macRemoved", account: config.account }) + "\n"); }
    catch { /* The app is told at its next start. */ }
  }

  private again(steady: boolean) {
    const kept = this.kept!;
    try { this.unlist = this.list({ ...this.profile, accountId: kept.config.account }); } catch { /* Only the invite command's words depend on it. */ }
    kept.timer = setTimeout(() => { void this.serve(kept.config).catch(() => undefined); }, kept.retry.next({ kind: steady ? "connected" : "failed" }));
  }

  private forget() {
    clearTimeout(this.kept?.timer);
    this.kept = undefined;
    const { unlist } = this;
    this.unlist = undefined;
    try { unlist?.(); } catch { /* It names a profile that no longer runs. */ }
  }

  /** The profile closes: the room stays this Mac's. */
  async stop() {
    this.releasing?.abort.abort();
    await this.releasing?.done;
    await this.end();
  }

  private giveBack(accountId: string) {
    if (this.releasing) return;
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, AbortSignal.timeout(RELEASE_MS)]);
    const ended = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const own = this.releasing = { abort, done: this.release({
      ...this.profile, accountId, signal, removed: this.removed === accountId, request: (path, body) => Promise.race([this.ask(accountId, path, body), ended]),
    }).then(() => { if (this.removed === accountId) this.removed = undefined; }, () => undefined).finally(() => { if (this.releasing === own) this.releasing = undefined; }) };
    ended.catch(() => undefined);
  }

  /** Null: Zeros lists no computer that is this Mac. Undefined: not known now. */
  private identify(account: string): string | null | undefined {
    const known = this.hosts.get(account);
    if (known) return known;
    try {
      const hostId = this.hostId({ ...this.profile, accountId: account });
      if (hostId) this.hosts.set(account, hostId);
      return hostId;
    } catch { return undefined; }
  }

  private tellDevices(account: string) {
    try { this.write?.(JSON.stringify({ type: "engine.macDevicesChanged", account }) + "\n"); }
    catch { /* The page asks again when it is opened. */ }
  }

  private async devices(account: string, remove?: string): Promise<MacDevices> {
    for (;;) {
      const { running, releasing } = this;
      if (running?.config.account === account) {
        const ended = running.serving.then(host => host.ended).then(() => undefined, () => undefined);
        const devices = running.abort.signal.aborted ? await ended : await Promise.race([running.opened, ended]);
        if (devices && !running.abort.signal.aborted) return devices(remove);
      } else if (releasing) await releasing.done;
      else return this.readDevices({ ...this.profile, accountId: account }, remove);
    }
  }

  private async end() {
    ++this.turn;
    const current = this.running;
    this.asked = false;
    this.forget();
    current?.abort.abort();
    this.report();
    if (!current) return;
    for (const finish of this.requests.values()) finish({ status: 503, data: null });
    try {
      const host = await current.serving.catch(() => undefined);
      await host?.ended;
    }
    finally { if (current === this.running) this.running = undefined; }
  }

  async accept(message: unknown, write: Write) {
    const reply = answer.safeParse(message);
    if (reply.success) {
      if (this.write === write) this.requests.get(reply.data.id)?.(reply.data.result);
      return;
    }
    const listing = devicesOf.safeParse(message);
    if (listing.success) {
      const { id, account, remove } = listing.data;
      const devices = await this.devices(account, remove).catch(() => null);
      write(JSON.stringify({ type: "engine.macDevices", id, devices }) + "\n");
      return;
    }
    const parsed = command.safeParse(message);
    if (!parsed.success) return;
    const { id, account, config } = parsed.data;
    try {
      let session: Session | undefined;
      if (!config) {
        await this.end();
        this.write = write;
      } else session = await this.configure(config, write);
      const available = config ? new Set(new MacWorkspaces(() => "all", new CredentialTripwire()).projectIds()) : new Set<string>();
      const projects = config ? listProjects([]).filter(project => available.has(project.canonicalId))
        .map(({ canonicalId, name }) => ({ id: canonicalId, name })) : [];
      write(JSON.stringify({ type: "engine.macAccess", id, ok: true, projects, hostId: this.identify(account) }) + "\n");
      // Also at a start: what was switched off may have ended before the room was given back.
      if (!config) this.giveBack(account);
      void session?.outcome.then(refused => write(JSON.stringify({ type: "engine.macOutcome", id, refused }) + "\n")).catch(() => {});
    } catch (error) {
      write(JSON.stringify({ type: "engine.macAccess", id, ok: false, ...(error instanceof MacRefusedError && { refused: error.refused }) }) + "\n");
    }
  }
}
