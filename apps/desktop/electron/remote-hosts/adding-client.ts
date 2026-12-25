import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { RemoteSignedTextSchema, type RemoteSignedText } from "@zeros/protocol/remote-directory";
import { RemoteMachineListSchema, type RemoteMachine } from "@zeros/protocol/remote-machines";
import { newSealKey, openForWish, REMOTE_ADDING_CONTEXTS, REMOTE_ADDING_LIMITS, RemoteAddingAnswerSchema, remoteAddingDigest, RemoteAddingListenSchema } from "@zeros/protocol/remote-adding";
import { committedCode } from "@zeros/protocol/relay/credentials";
import { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import { generateDeviceKey, nodeRemoteCrypto } from "../../src/engine/host/device-keys";
import { hostSigned } from "../../src/engine/host/named-room";
import type { MachineRequest } from "./device-registration";

const ROOT = "/v1/remote-hosts/machines";
const REFUSALS: Readonly<Record<string, string>> = { machine_adding_another: "adding-another", machine_wishes_limit: "too-many-tries" };
/** Between two looks whether its setup runs by now, and between two questions that came back at once. */
const LOOK_MS = 3_000, SPACING_MS = 1_000;
const AskedSchema = z.strictObject({ id: z.string() });
const WaitedSchema = z.discriminatedUnion("state", [z.strictObject({ state: z.literal("waiting") }), z.strictObject({ state: z.literal("answered"), answer: RemoteSignedTextSchema })]);

export type AddingInvitation = { ok: true; name: string; invitation: z.infer<typeof RelayInvitationSchema> } | { ok: false; reason: string };
type Ended = { ok: false; reason: string };
const ended = (reason: string): Ended => ({ ok: false, reason });

/**
 * Asks one of the person's own computers for an invitation through Zeros, once its setup waits. Zeros carries it and can't read
 * it. It could still put one of its own there, so only one counts that names the computer of the person's list and takes no other
 * code than the one that they type at that computer.
 */
export class OwnComputerAdding {
  /** For as long as this sign-in, so that a second try isn't another device. It opens nothing. */
  private readonly signer = generateDeviceKey().signer;

  /** `request`: never as anyone but `account`. */
  constructor(private readonly deps: { account: string; request: MachineRequest; wait?: (ms: number, signal: AbortSignal) => Promise<unknown> }) {}

  /** `idle`: its setup doesn't run yet. This waits for it. */
  async invitation(machineId: string, deviceName: string, signal: AbortSignal, idle: () => void): Promise<AddingInvitation> {
    try {
      const { status, data } = await this.deps.request("GET", ROOT, undefined, { signal });
      const computer = status === 200 && RemoteMachineListSchema.parse(data).machines.find(row => row.machineId === machineId);
      if (!computer || computer.kind !== "personal") return ended("unavailable");
      const until = performance.now() + REMOTE_ADDING_LIMITS.lifeMs;
      // Setup may have begun anew since Zeros last heard from it. Then the first wish names the number before.
      for (let again = false; ; again = true) {
        const listening = await this.listens(machineId, until, signal, idle);
        if (typeof listening !== "string") return listening;
        const answer = await this.ask(computer, deviceName, listening, until, signal);
        if (answer !== "again") return answer;
        if (again) return ended("unavailable");
      }
    } catch { return ended(signal.aborted ? "cancelled" : "unavailable"); }
  }

  private wait(ms: number, signal: AbortSignal) { return (this.deps.wait ?? ((time, end) => pause(time, undefined, { signal: end })))(ms, signal); }

  private async listens(machineId: string, until: number, signal: AbortSignal, idle: () => void): Promise<string | Ended> {
    for (let told = false; performance.now() < until; await this.wait(LOOK_MS, signal)) {
      const reply = await this.deps.request("GET", `${ROOT}/${machineId}/adding`, undefined, { signal });
      if (reply.status === 200) return RemoteAddingListenSchema.shape.listening.parse((reply.data as { listening?: unknown }).listening);
      if (reply.code !== "machine_not_listening") return ended("unavailable");
      if (!told) idle();
      told = true;
    }
    return ended("expired");
  }

  private async ask(computer: RemoteMachine, deviceName: string, listening: string, until: number, signal: AbortSignal): Promise<AddingInvitation | "again"> {
    const { account, request } = this.deps, { machineId, hostId, profileId } = computer, at = `${ROOT}/${machineId}/adding`, seal = newSealKey();
    const wish = hostSigned(this.signer, REMOTE_ADDING_CONTEXTS.wish, { machineId, hostId, profileId, accountId: account, deviceKey: this.signer.publicKey, deviceName, sealKey: seal.publicKey, listening });
    const asked = await request("POST", at, wish);
    if (asked.code === "machine_not_listening") return "again";
    if (asked.status !== 201) return ended(REFUSALS[asked.code ?? ""] ?? "unavailable");
    const id = remoteAddingDigest(wish.payload);
    let answered = false;
    try {
      if (AskedSchema.parse(asked.data).id !== id) return ended("unavailable");
      while (performance.now() < until) {
        const from = performance.now();
        const reply = await request("POST", `${at}/wait`, { id }, { signal, timeoutMs: REMOTE_ADDING_LIMITS.holdMs + 15_000 });
        if (reply.status === 404 || reply.code === "machine_not_listening") return "again";
        const waited = WaitedSchema.parse(reply.data);
        if (waited.state === "answered") {
          answered = true;
          return this.read(waited.answer, id, computer, sealed => openForWish(sealed, wish.payload, seal.secretKey));
        }
        await this.wait(Math.max(0, SPACING_MS - (performance.now() - from)), signal);
      }
      return ended("expired");
    } finally {
      if (!answered) void request("POST", `${at}/cancel`, { id }).catch(() => undefined);
    }
  }

  private read({ payload, signature }: RemoteSignedText, wish: string, { hostId, profileId, hostKey, name }: RemoteMachine, open: (sealed: string) => string): AddingInvitation | "again" {
    if (!nodeRemoteCrypto.verify(hostKey, new TextEncoder().encode(`${REMOTE_ADDING_CONTEXTS.answer}\0${payload}`), signature)) return ended("unavailable");
    const said = RemoteAddingAnswerSchema.parse(JSON.parse(payload)), { answer } = said;
    if (said.wish !== wish || said.hostId !== hostId || said.profileId !== profileId) return ended("unavailable");
    if (answer.state === "refused") return "again";
    if (answer.state !== "invited") return ended(answer.state === "busy" ? "adding-another" : "too-many-tries");
    const invitation = RelayInvitationSchema.parse(JSON.parse(open(answer.sealed)));
    if (invitation.mode !== "pair" || invitation.hostId !== hostId || invitation.profileId !== profileId || invitation.hostKey !== hostKey ||
        committedCode(invitation.invitationId) !== "required") return ended("unavailable");
    return { ok: true, name, invitation };
  }
}
