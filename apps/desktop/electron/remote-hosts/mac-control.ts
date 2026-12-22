import { randomUUID } from "node:crypto";
import { RemoteMachineEnrollSchema } from "@zeros/protocol/remote-machines";
import { encoded } from "@zeros/protocol/relay/credentials";
import { z } from "zod";
import type { MacProject, MacSelection } from "../../shared/mac-access";
import type { MachineRequest } from "./device-registration";

const reply = z.strictObject({
  type: z.literal("engine.macAccess"), id: z.uuid(), ok: z.boolean(),
  projects: z.array(z.strictObject({ id: z.uuid(), name: z.string().max(1024) })).max(1000).optional(),
});
const id = z.uuid();
const room = z.strictObject({ roomId: encoded(16), roomKey: encoded(32) });
const request = z.discriminatedUnion("path", [
  z.strictObject({ id, path: z.literal("/v1/remote-hosts/machines"), body: RemoteMachineEnrollSchema.extend({ organizationId: z.null() }) }),
  z.strictObject({ id, path: z.literal("/v1/remote-hosts/relay/reserve"), body: room }),
  z.strictObject({ id, path: z.literal("/v1/remote-hosts/relay/ticket"), body: room.extend({ slot: encoded(16), issuedAt: z.int().positive() }) }),
  z.strictObject({ id, path: z.literal("/v1/remote-hosts/relay/remove"), body: z.strictObject({ roomId: encoded(16), slot: encoded(16) }) }),
]);

/** This channel starts at the attached engine's private pipe. Main chooses
 * every endpoint. No token or account request enters the renderer. */
export class MacControl {
  private readonly pending = new Map<string, (projects?: MacProject[]) => void>();
  private active = false;
  constructor(private readonly deps: {
    account: string; origin: string; base: string;
    request: MachineRequest;
    current(): boolean;
    send(message: Record<string, unknown>): boolean;
  }) {}

  apply(selection: MacSelection | null) {
    const { account, origin, base } = this.deps;
    const config = selection === null ? null : { account, origin, base, selection };
    if (config && !this.deps.current()) throw new Error("Remote access unavailable");
    this.active = !!config;
    return new Promise<MacProject[]>((resolve, reject) => {
      const id = randomUUID();
      const finish = (projects?: MacProject[]) => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (projects && (!config || (this.active && this.deps.current()))) resolve(projects);
        else reject(new Error("Remote access unavailable"));
      };
      const timeout = setTimeout(finish, 25_000);
      this.pending.set(id, finish);
      if (!this.deps.send({ type: "host.macAccess", id, config })) finish();
    });
  }

  async accept(message: unknown) {
    const result = reply.safeParse(message);
    if (result.success) {
      this.pending.get(result.data.id)?.(result.data.ok ? result.data.projects : undefined);
      return;
    }
    if (!message || typeof message !== "object" || !("type" in message) || message.type !== "engine.macRequest") return;
    const { type: _, ...fields } = message;
    const parsed = request.safeParse(fields);
    if (!parsed.success || !this.active || !this.deps.current()) return;
    const { path, id, body } = parsed.data;
    const answer = await this.deps.request("POST", path, body).catch(() => null);
    if (!this.active || !this.deps.current()) return;
    this.deps.send({ type: "host.macAnswer", id, result: { status: answer?.status ?? 503, data: answer?.data ?? null } });
  }
}
