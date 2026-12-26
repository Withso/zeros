import { RemoteMachineListSchema, type RemoteMachine } from "@zeros/protocol/remote-machines";
import type { PairedHost } from "./paired-hosts";
import type { RemoteHostsIdentity } from "./service";

const ROOT = "/v1/remote-hosts/machines";
/** Waits between tries while Zeros can't be reached, or its administrator has not added this person yet. */
const RETRY_MS = [5_000, 30_000, 120_000, 300_000];
/** An hour of trying. After that the next Connect starts again. */
const TRIES = 16;
/** Somebody who lost their access waits for the word that they were added again. An hour as well. */
const AGAIN_MS = [5_000, 30_000, 60_000], AGAIN_TRIES = 60;

export type RegisteredHost = Pick<PairedHost, "hostId" | "profileId" | "hostKey" | "controllerKey">;
/** The pairing's own key signs for this account and computer. Null once the pairing ended or its key can't be read. */
export type ProveDevice = (input: { accountId: string; machineId: string; at: number }) => Promise<string | null>;
/** One request as the session main holds now. It rejects when signed out or when Zeros can't be reached. */
export type MachineRequest = (method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<{ status: number; code?: string; data: unknown }>;

/** By computer, as Zeros lists them for one person. */
export interface Standing { gone: string[]; confirmed: string[]; projects: Record<string, string[]>; names: Record<string, string> }

export interface DeviceRegistrationDeps {
  request: MachineRequest;
  identity: () => RemoteHostsIdentity | null;
  now?: () => number;
  /** Resolves early when `signal` aborts. */
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * `listed`: Zeros names this device for that computer under this sign-in, and
 * the host hears it within seconds. `held`: it did so already, and could not be
 * told of this sign-in. `refused`: this pairing's key can never be listed again,
 * so the device must be paired anew. `later`: nothing is known yet.
 */
type Outcome = "listed" | "held" | "refused" | "later";
type Run = { stop: AbortController; first: Promise<Outcome>; last: Promise<Outcome> };

/** Ends early when `signal` aborts. */
export const pause = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  timer.unref?.();
  signal.addEventListener("abort", done, { once: true });
  if (signal.aborted) done();
});

/**
 * Tells Zeros which of the signed-in person's devices this is, for computers
 * they paired it with that are enrolled. Zeros learns nothing about any other
 * paired computer: the app asks which enrolled ones this person may use, and
 * compares them here. Pairing and connecting never wait for it or fail by it.
 */
export class DeviceRegistrations {
  private readonly runs = new Map<string, Run>();
  private readonly settled = new Map<string, "listed" | "refused">();

  constructor(private readonly deps: DeviceRegistrationDeps) {}

  /**
   * Registers this pairing unless that is done or under way. The answer is the first try's; later ones go on without it.
   * `named` hears the name that Zeros lists the computer under.
   */
  start(host: RegisteredHost, owner: RemoteHostsIdentity, prove: ProveDevice, named?: (name: string) => void): Promise<Outcome> {
    const key = keyOf(owner, host), known = this.settled.get(key);
    if (known) return Promise.resolve(known);
    return (this.runs.get(key) ?? this.run(key, host, owner, prove, named)).first;
  }

  /**
   * Asks from the first try, whatever was said before, and answers with what came of it, up to an hour later. For
   * somebody an administrator took off that computer: `refused` says that they are on it again, since Zeros answers
   * only its people but never takes back a removed key.
   */
  again(host: RegisteredHost, owner: RemoteHostsIdentity, prove: ProveDevice): Promise<Outcome> {
    const key = keyOf(owner, host);
    this.runs.get(key)?.stop.abort();
    this.settled.delete(key);
    return this.run(key, host, owner, prove, undefined, AGAIN_MS, AGAIN_TRIES).last;
  }

  private run(key: string, host: RegisteredHost, owner: RemoteHostsIdentity, prove: ProveDevice, named?: (name: string) => void, waits = RETRY_MS, most = TRIES): Run {
    const stop = new AbortController();
    let answered!: (outcome: Outcome) => void;
    const first = new Promise<Outcome>(resolve => { answered = resolve; });
    const last = this.keepTrying(host, owner, prove, stop.signal, answered, waits, most, named).then(outcome => {
      if (this.runs.get(key) === run) this.runs.delete(key);
      if (stop.signal.aborted) return "later" as const;
      if (outcome === "listed" || outcome === "refused") this.settled.set(key, outcome);
      return outcome;
    });
    const run: Run = { stop, first, last };
    this.runs.set(key, run);
    return run;
  }

  /** The owner forgot this host: its key is of no more use there. Best effort, since the host ends the access itself. */
  forget(host: RegisteredHost, owner: RemoteHostsIdentity): void {
    const key = keyOf(owner, host);
    this.runs.get(key)?.stop.abort();
    this.settled.delete(key);
    void this.machineOf(host, owner).then(async machine => {
      if (machine?.devices?.includes(host.controllerKey)) await this.ask(owner, "POST", `${ROOT}/${machine.machineId}/devices/remove`, { deviceKey: host.controllerKey });
    }).catch(() => undefined);
  }

  /** Whose each enrolled computer is, as Zeros lists it for this person: an organization's, or null for their own. Undefined: no answer. */
  async owners(hosts: readonly RegisteredHost[], owner: RemoteHostsIdentity): Promise<ReadonlyMap<string, string | null> | undefined> {
    const machines = await this.machines(owner);
    return machines && new Map(hosts.flatMap(host => { const row = machines.find(row => same(row, host)); return row ? [[host.hostId, row.organizationId] as const] : []; }));
  }

  /** The organization an enrolled computer belongs to, as Zeros lists it for this person. */
  async organizationOf(host: RegisteredHost, owner: RemoteHostsIdentity): Promise<string | undefined> {
    return (await this.machineOf(host, owner))?.organizationId ?? undefined;
  }

  /**
   * What Zeros lists for this person now. `confirmed`: with this pairing's own
   * key. An administrator is given every computer of the organization, also one
   * that removed them, so the row alone proves nothing. `projects`: theirs on an
   * organization's computer, left out where Zeros didn't say. Undefined: no answer.
   */
  async standing(hosts: readonly RegisteredHost[], owner: RemoteHostsIdentity): Promise<Standing | undefined> {
    const machines = await this.machines(owner, "?projects=1"), rowOf = (host: RegisteredHost) => machines?.find(row => same(row, host));
    return machines && {
      gone: hosts.filter(host => !rowOf(host)).map(host => host.hostId),
      confirmed: hosts.filter(host => rowOf(host)?.devices?.includes(host.controllerKey)).map(host => host.hostId),
      projects: Object.fromEntries(hosts.flatMap(host => { const projects = rowOf(host)?.projects; return projects ? [[host.hostId, projects]] : []; })),
      names: Object.fromEntries(hosts.flatMap(host => { const name = rowOf(host)?.name; return name ? [[host.hostId, name]] : []; })),
    };
  }

  /** Signed out, another account, or the feature is off. */
  stop(): void {
    for (const run of this.runs.values()) run.stop.abort();
    this.runs.clear();
    this.settled.clear();
  }

  private async keepTrying(host: RegisteredHost, owner: RemoteHostsIdentity, prove: ProveDevice, signal: AbortSignal, answered: (outcome: Outcome) => void, waits: readonly number[], most: number, named?: (name: string) => void): Promise<Outcome> {
    let outcome: Outcome = "later";
    for (let tries = 0; tries < most && outcome === "later" && !signal.aborted && this.holds(owner); tries++) {
      if (tries) await (this.deps.wait ?? pause)(waits[Math.min(tries, waits.length) - 1]!, signal);
      if (!signal.aborted) outcome = await this.once(host, owner, prove, signal, named).catch(() => "later" as const);
      answered(outcome);
    }
    answered(outcome);
    return outcome;
  }

  private async once(host: RegisteredHost, owner: RemoteHostsIdentity, prove: ProveDevice, signal: AbortSignal, named?: (name: string) => void): Promise<Outcome> {
    const machine = await this.machineOf(host, owner);
    if (machine && !signal.aborted) named?.(machine.name);
    // Not enrolled as far as this person can see, or they are not one of its people yet.
    if (!machine?.devices) return "later";
    const answer = await this.register(host, machine.machineId, owner, prove, signal).catch(() => "later" as const);
    return answer === "later" && machine.devices.includes(host.controllerKey) ? "held" : answer;
  }

  /** Also a key Zeros names already: signing this sign-in out from another device then takes it off. */
  private async register(host: RegisteredHost, machineId: string, owner: RemoteHostsIdentity, prove: ProveDevice, signal: AbortSignal): Promise<Outcome> {
    const at = (this.deps.now ?? Date.now)(), signature = await prove({ accountId: owner.account, machineId, at });
    if (!signature || signal.aborted) return "later";
    const reply = await this.ask(owner, "POST", `${ROOT}/${machineId}/devices`, { deviceKey: host.controllerKey, at, signature });
    if (reply.status === 204) return "listed";
    return reply.code === "machine_device_removed" || reply.code === "machine_device_taken" ? "refused" : "later";
  }

  private async machineOf(host: RegisteredHost, owner: RemoteHostsIdentity) {
    return (await this.machines(owner))?.find(row => same(row, host));
  }

  private async machines(owner: RemoteHostsIdentity, asking = "") {
    const reply = await this.ask(owner, "GET", ROOT + asking);
    return reply.status === 200 ? RemoteMachineListSchema.parse(reply.data).machines : undefined;
  }

  /** Never as anyone but `owner`: main's session can change while a request waits for its token. */
  private async ask(owner: RemoteHostsIdentity, ...request: Parameters<MachineRequest>) {
    if (!this.holds(owner)) throw new Error("signed out");
    const reply = await this.deps.request(...request);
    if (!this.holds(owner)) throw new Error("signed out");
    return reply;
  }

  private holds(owner: RemoteHostsIdentity): boolean {
    const now = this.deps.identity();
    return now?.account === owner.account && now.session === owner.session;
  }
}

/** The key the person checked when they paired, not only an id anyone could enroll under. */
const same = (row: RemoteMachine, host: RegisteredHost) => row.hostId === host.hostId && row.profileId === host.profileId && row.hostKey === host.hostKey;

const keyOf = (owner: RemoteHostsIdentity, host: RegisteredHost) => JSON.stringify([owner.account, owner.session, host.hostId, host.controllerKey]);

/** {@link MachineRequest} over main's own sign-in and control plane. */
export function machineRequest(deps: { token: () => Promise<string | null>; base: () => string; fetch: (url: string, init: RequestInit) => Promise<Response> }): MachineRequest {
  return async (method, path, body, { timeoutMs = 15_000, signal } = {}) => {
    const token = await deps.token();
    if (!token) throw new Error("signed out");
    const reply = await deps.fetch(deps.base() + path, {
      method, redirect: "error", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      headers: { authorization: "Bearer " + token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (reply.status === 204) return { status: 204, data: null };
    const data = await reply.json().catch(() => null) as { error?: { code?: unknown } } | null;
    const code = data?.error?.code;
    return { status: reply.status, data, ...(typeof code === "string" ? { code } : {}) };
  };
}
