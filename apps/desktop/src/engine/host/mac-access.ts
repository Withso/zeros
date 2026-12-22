import { randomUUID } from "node:crypto";
import { z } from "zod";
import { listProjects } from "../db/projects";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { releaseMacRoom, startMacServing } from "./mac-serving";
import { MacWorkspaces } from "./mac-workspaces";
import { CredentialTripwire } from "./credential-tripwire";

const configuration = z.strictObject({
  account: z.uuid(), origin: z.string().regex(/^https:\/\/zeros-relay-staging\.[a-z0-9-]+\.workers\.dev$/),
  base: z.url({ protocol: /^https$/ }).max(2048),
  selection: z.union([z.literal("all"), z.array(z.uuid()).max(1000)]),
});
const result = z.strictObject({ status: z.int(), data: z.unknown() });
const command = z.strictObject({ type: z.literal("host.macAccess"), id: z.uuid(), config: configuration.nullable() });
const answer = z.strictObject({ type: z.literal("host.macAnswer"), id: z.uuid(), result });
type Configuration = z.infer<typeof configuration>;
type Write = (line: string) => void;
type Session = Awaited<ReturnType<typeof startMacServing>>;
type Receipt = z.infer<typeof result>;
/** Less than the app waits for the switch, which a removal still running holds back. */
const RELEASE_MS = 10_000;

export class MacAccess {
  private running?: { abort: AbortController; config: Configuration; serving: Promise<Session> };
  private last?: Configuration;
  private releasing?: { abort: AbortController; done: Promise<void> };
  private turn = 0;
  private write?: Write;
  private readonly requests = new Map<string, (reply: Receipt) => void>();

  constructor(private readonly profile: { data: string; profileKey: Buffer; ports: LocalEnginePorts },
    private readonly start = startMacServing, private readonly release = releaseMacRoom) {}

  get active() { return !!this.running && !this.running.abort.signal.aborted; }

  private request(path: string, body: unknown): Promise<Receipt> {
    return this.active ? this.ask(path, body) : Promise.reject(new Error("No signed-in desktop"));
  }

  private ask(path: string, body: unknown): Promise<Receipt> {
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
      try { write(JSON.stringify({ type: "engine.macRequest", id, path, body }) + "\n"); }
      catch { this.requests.get(id)?.({ status: 503, data: null }); }
    });
  }

  async configure(config: Configuration, write: Write): Promise<Session> {
    if (this.releasing) {
      // A removal still on its way could take the room reserved now.
      const { turn } = this;
      await this.releasing.done;
      if (turn !== this.turn) throw new Error("Switched off again");
    }
    this.last = config;
    const existing = this.running;
    if (existing) {
      if (config.account !== existing.config.account || config.base !== existing.config.base || config.origin !== existing.config.origin)
        throw new Error("Another profile is serving");
      this.write = write;
      existing.config.selection = config.selection;
      const host = await existing.serving;
      await host.ready;
      existing.abort.signal.throwIfAborted();
      host.refresh();
      return host;
    }
    const abort = new AbortController();
    this.write = write;
    const selected = { ...config };
    const serving = Promise.resolve().then(() => this.start({
      ...this.profile, signal: abort.signal, accountId: config.account, base: config.base, origin: config.origin,
      projects: () => selected.selection === "all" ? "all" : new Set(selected.selection),
      request: (path, body) => this.request(path, body),
    }));
    const own = this.running = { config: selected, abort, serving };
    const ended = () => {
      if (this.running === own) this.running = undefined;
      abort.abort();
    };
    try {
      const host = await serving;
      void host.ended.then(ended, ended);
      await host.ready;
      abort.signal.throwIfAborted();
      return host;
    } catch (error) { ended(); throw error; }
  }

  /** The profile closes: the room stays this Mac's. */
  async stop() {
    this.releasing?.abort.abort();
    await this.releasing?.done;
    await this.end();
  }

  private giveBack(accountId: string) {
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, AbortSignal.timeout(RELEASE_MS)]);
    const ended = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    const own = this.releasing = { abort, done: this.release({
      ...this.profile, accountId, signal, request: (path, body) => Promise.race([this.ask(path, body), ended]),
    }).catch(() => undefined).finally(() => { if (this.releasing === own) this.releasing = undefined; }) };
    ended.catch(() => undefined);
  }

  private async end() {
    ++this.turn;
    const current = this.running;
    if (!current) return;
    current.abort.abort();
    for (const finish of this.requests.values()) finish({ status: 503, data: null });
    try { await (await current.serving).ended; }
    finally { if (current === this.running) this.running = undefined; }
  }

  async accept(message: unknown, write: Write) {
    const reply = answer.safeParse(message);
    if (reply.success) {
      if (this.write === write) this.requests.get(reply.data.id)?.(reply.data.result);
      return;
    }
    const parsed = command.safeParse(message);
    if (!parsed.success) return;
    const { id, config } = parsed.data;
    try {
      let session: Session | undefined;
      const { last } = this;
      if (!config) {
        this.last = undefined;
        await this.end();
      }
      else session = await this.configure(config, write);
      const available = config ? new Set(new MacWorkspaces(() => "all", new CredentialTripwire()).projectIds()) : new Set<string>();
      const projects = config ? listProjects([]).filter(project => available.has(project.canonicalId))
        .map(({ canonicalId, name }) => ({ id: canonicalId, name })) : [];
      write(JSON.stringify({ type: "engine.macAccess", id, ok: true, projects }) + "\n");
      if (!config && last) this.giveBack(last.account);
      void session?.outcome.then(refused => write(JSON.stringify({ type: "engine.macOutcome", id, refused }) + "\n")).catch(() => {});
    } catch {
      write(JSON.stringify({ type: "engine.macAccess", id, ok: false }) + "\n");
    }
  }
}
