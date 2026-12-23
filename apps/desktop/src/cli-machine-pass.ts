// What a paired computer asks Zeros by its own key alone, without a sign-in: a pass for its command routes after its
// sign-in ran out, and the end of that sign-in at `zeros logout`.
import { DEVICE_MACHINE_PASS_PATH, DeviceMachinePassReplySchema, deviceMachineProofMessage, type DeviceMachinePassReply } from "@zeros/protocol/device-commands";
import type { MachineRecord, MachineSigner } from "./cli-machine-store";

export type MachineIdentity = { record: MachineRecord; signer: MachineSigner };
/** The `/v1` routes of one preview: its base address and a sender that never follows a redirect. */
export type PreviewCalls = { base: string; request(url: string, init: RequestInit): Promise<Response> };
export type PassAnswer =
  | { kind: "pass"; given: DeviceMachinePassReply }
  | { kind: "ended" }
  /** `older`: a Zeros without passes. `later`: no answer that means anything. */
  | { kind: "older" | "later" | "sign_in_required" | "machine_released" | "machine_proof_invalid" }
  /** `serverTime`: what Zeros' own clock said with that answer. */
  | { kind: "machine_clock_wrong"; serverTime?: number };

/** `at`: the time in the signed text, by Zeros' clock as far as it is known. */
export async function askByKey(calls: PreviewCalls, action: "pass" | "end", { record, signer }: MachineIdentity, at: number): Promise<PassAnswer> {
  const machineId = record.machineId!, sessionId = record.boundSessionId!, signed = { machineId, sessionId, at: new Date(at).toISOString() };
  let reply: Response;
  try {
    reply = await calls.request(calls.base + DEVICE_MACHINE_PASS_PATH, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...signed, signature: signer.sign(deviceMachineProofMessage({ action, ...signed })) }) });
  } catch { return { kind: "later" }; }
  if (reply.status === 204 && action === "end") return { kind: "ended" };
  // An older Zeros asks for a sign-in here; this one never does.
  if (reply.status === 404 || reply.status === 401) { await reply.body?.cancel().catch(() => {}); return { kind: "older" }; }
  const body: unknown = await reply.json().catch(() => null);
  if (reply.status === 200 && action === "pass") {
    const given = DeviceMachinePassReplySchema.safeParse(body);
    return given.success ? { kind: "pass", given: given.data } : { kind: "later" };
  }
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code;
  if (code === "machine_clock_wrong") {
    const serverTime = Date.parse(reply.headers.get("date") ?? "");
    return { kind: code, ...(Number.isFinite(serverTime) && { serverTime }) };
  }
  return { kind: code === "sign_in_required" || code === "machine_released" || code === "machine_proof_invalid" ? code : "later" };
}
