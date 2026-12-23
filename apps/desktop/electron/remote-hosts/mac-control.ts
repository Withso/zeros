import { randomUUID } from "node:crypto";
import { RemoteMachineEnrollSchema } from "@zeros/protocol/remote-machines";
import { encoded } from "@zeros/protocol/relay/credentials";
import { z } from "zod";
import { MAC_REFUSALS, MAC_STAYS_OFF, MacRefusedError, type MacProject, type MacRefusal, type MacSelection } from "../../shared/mac-access";
import type { MachineRequest } from "./device-registration";

const reply = z.strictObject({
  type: z.literal("engine.macAccess"), id: z.uuid(), ok: z.boolean(),
  projects: z.array(z.strictObject({ id: z.uuid(), name: z.string().max(1024) })).max(1000).optional(),
  refused: z.enum(MAC_STAYS_OFF).optional(), hostId: z.uuid().nullable().optional(),
});
const removed = z.strictObject({ type: z.literal("engine.macRemoved"), account: z.uuid() });
const outcome = z.strictObject({
  type: z.literal("engine.macOutcome"), id: z.uuid(), refused: z.enum(Object.keys(MAC_REFUSALS) as MacRefusal[]).nullable(),
});
const id = z.uuid(), account = z.uuid();
const room = z.strictObject({ roomId: encoded(16), roomKey: encoded(32),
  machine: z.strictObject({ hostId: z.uuid(), profileId: z.uuid() }).optional() });
const request = z.discriminatedUnion("path", [
  z.strictObject({ id, account, path: z.literal("/v1/remote-hosts/machines"), body: RemoteMachineEnrollSchema.extend({ organizationId: z.null() }) }),
  z.strictObject({ id, account, path: z.literal("/v1/remote-hosts/relay/reserve"), body: room }),
  z.strictObject({ id, account, path: z.literal("/v1/remote-hosts/relay/ticket"), body: room.extend({ slot: encoded(16), issuedAt: z.int().positive() }) }),
  z.strictObject({ id, account, path: z.literal("/v1/remote-hosts/relay/remove"), body: z.strictObject({ roomId: encoded(16), slot: encoded(16) }) }),
]);

const RELEASE_MS = 15_000;

/** This channel starts at the attached engine's private pipe. Main chooses
 * every endpoint. No token or account request enters the renderer. */
export class MacControl {
  private readonly pending = new Map<string, (projects?: MacProject[], refused?: MacRefusedError["refused"]) => void>();
  private active = false;
  private latest?: string;
  private turn = 0;
  private releasable = 0;
  constructor(private readonly deps: {
    account: string; origin: string; base: string;
    request: MachineRequest;
    current(): boolean;
    /** Once main has read again whether this account may do this. */
    settled(): Promise<void>;
    send(message: Record<string, unknown>): boolean;
    outcome(refused: MacRefusal | null): void;
    identified(hostId: string | null): void;
    /** The account's owner removed this Mac: it is off here, and stays off. */
    removed(): void;
  }) {}

  private async allowed() {
    if (!this.deps.current()) await this.deps.settled();
    return this.deps.current();
  }

  /** `pressed`: only then may this Mac be added to the account. */
  async apply(selection: MacSelection | null, pressed = false) {
    const turn = ++this.turn;
    if (selection !== null && !this.deps.current() && (!await this.allowed() || turn !== this.turn)) throw new Error("Remote access unavailable");
    return this.tell(selection, pressed);
  }

  private tell(selection: MacSelection | null, pressed: boolean) {
    const { account, origin, base } = this.deps;
    const config = selection === null ? null : { account, origin, base, selection, ...(pressed && { pressed: true }) };
    this.active = !!config;
    // The engine gives the room back after it stopped, and acknowledged that.
    this.releasable = config ? 0 : Date.now() + RELEASE_MS;
    return new Promise<MacProject[]>((resolve, reject) => {
      const id = this.latest = randomUUID();
      const finish = (projects?: MacProject[], refused?: MacRefusedError["refused"]) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        const refuse = () => reject(refused ? new MacRefusedError(refused) : new Error("Remote access unavailable"));
        if (!projects) refuse();
        else if (!config) resolve(projects);
        else void this.allowed().then(ok => ok && this.active ? resolve(projects) : refuse());
      };
      const timeout = setTimeout(() => finish(), 25_000);
      this.pending.set(id, finish);
      if (!this.deps.send({ type: "host.macAccess", id, account, config })) finish();
    });
  }

  async accept(message: unknown) {
    const result = reply.safeParse(message);
    if (result.success) {
      if (result.data.hostId !== undefined) this.deps.identified(result.data.hostId);
      this.pending.get(result.data.id)?.(result.data.ok ? result.data.projects : undefined, result.data.refused);
      return;
    }
    const gone = removed.safeParse(message);
    if (gone.success) {
      if (gone.data.account === this.deps.account && await this.allowed()) this.deps.removed();
      return;
    }
    const first = outcome.safeParse(message);
    if (first.success) {
      if (await this.allowed() && first.data.id === this.latest && this.active) this.deps.outcome(first.data.refused);
      return;
    }
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "engine.macRequest") return;
    const { type: _, ...fields } = message;
    const parsed = request.safeParse(fields);
    if (!parsed.success) return;
    const { path, id, account, body } = parsed.data;
    const respond = (status: number, data: unknown, code?: string) => this.deps.send({ type: "host.macAnswer", id, result: { status, data, code } });
    // Whoever signed in here since can't answer for this Mac's owner: Relay would call the room unknown.
    if (account !== this.deps.account) return void respond(403, null);
    const allowed = async () => await this.allowed() && (this.active || (path === "/v1/remote-hosts/relay/remove" && Date.now() < this.releasable));
    if (!await allowed()) return;
    const answer = await this.deps.request("POST", path, body).catch(() => null);
    if (!await allowed()) return;
    respond(answer?.status ?? 503, answer?.data ?? null, answer?.code);
  }
}
