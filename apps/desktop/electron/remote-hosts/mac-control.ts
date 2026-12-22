import { randomUUID } from "node:crypto";
import { RemoteMachineEnrollSchema } from "@zeros/protocol/remote-machines";
import { encoded } from "@zeros/protocol/relay/credentials";
import { z } from "zod";
import { MAC_REFUSALS, OtherAccountError, type MacProject, type MacRefusal, type MacSelection } from "../../shared/mac-access";
import type { MachineRequest } from "./device-registration";

const reply = z.strictObject({
  type: z.literal("engine.macAccess"), id: z.uuid(), ok: z.boolean(),
  projects: z.array(z.strictObject({ id: z.uuid(), name: z.string().max(1024) })).max(1000).optional(),
  otherAccount: z.literal(true).optional(),
});
const outcome = z.strictObject({
  type: z.literal("engine.macOutcome"), id: z.uuid(), refused: z.enum(Object.keys(MAC_REFUSALS) as MacRefusal[]).nullable(),
});
const id = z.uuid(), account = z.uuid();
const room = z.strictObject({ roomId: encoded(16), roomKey: encoded(32) });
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
  private readonly pending = new Map<string, (projects?: MacProject[], otherAccount?: boolean) => void>();
  private active = false;
  private latest?: string;
  private releasable = 0;
  constructor(private readonly deps: {
    account: string; origin: string; base: string;
    request: MachineRequest;
    current(): boolean;
    send(message: Record<string, unknown>): boolean;
    outcome(refused: MacRefusal | null): void;
  }) {}

  apply(selection: MacSelection | null) {
    const { account, origin, base } = this.deps;
    const config = selection === null ? null : { account, origin, base, selection };
    if (config && !this.deps.current()) throw new Error("Remote access unavailable");
    this.active = !!config;
    // The engine gives the room back after it stopped, and acknowledged that.
    this.releasable = config ? 0 : Date.now() + RELEASE_MS;
    return new Promise<MacProject[]>((resolve, reject) => {
      const id = this.latest = randomUUID();
      const finish = (projects?: MacProject[], otherAccount?: boolean) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (projects && (!config || (this.active && this.deps.current()))) resolve(projects);
        else reject(otherAccount ? new OtherAccountError() : new Error("Remote access unavailable"));
      };
      const timeout = setTimeout(() => finish(), 25_000);
      this.pending.set(id, finish);
      if (!this.deps.send({ type: "host.macAccess", id, config })) finish();
    });
  }

  async accept(message: unknown) {
    const result = reply.safeParse(message);
    if (result.success) {
      this.pending.get(result.data.id)?.(result.data.ok ? result.data.projects : undefined, result.data.otherAccount);
      return;
    }
    const first = outcome.safeParse(message);
    if (first.success) {
      if (first.data.id === this.latest && this.active && this.deps.current()) this.deps.outcome(first.data.refused);
      return;
    }
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "engine.macRequest") return;
    const { type: _, ...fields } = message;
    const parsed = request.safeParse(fields);
    if (!parsed.success) return;
    const { path, id, account, body } = parsed.data;
    const respond = (status: number, data: unknown) => this.deps.send({ type: "host.macAnswer", id, result: { status, data } });
    // Whoever signed in here since can't answer for this Mac's owner: Relay would call the room unknown.
    if (account !== this.deps.account) return void respond(403, null);
    const allowed = () => this.deps.current() && (this.active || (path === "/v1/remote-hosts/relay/remove" && Date.now() < this.releasable));
    if (!allowed()) return;
    const answer = await this.deps.request("POST", path, body).catch(() => null);
    if (!allowed()) return;
    respond(answer?.status ?? 503, answer?.data ?? null);
  }
}
