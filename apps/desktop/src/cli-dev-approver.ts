// `zeros machine approver …`: a Dev-only stand-in for the Zeros app as the approver of a paired computer's commands,
// for live checks and as a harness until the app's approval surface exists. It works only against a Zeros Dev preview.
//
// It is the app's own code with the CLI login underneath: AppDevicePairing pairs a computer from a Cloud chat with the
// same commit-reveal comparison code, and AppDeviceApprovals signs a decision over exactly the fields shown here. The
// computer pins this approver's key at pairing, as it pins the app's, and verifies every statement itself.
//
// To the control plane it is an app install: a command registration named "<host> (Dev approver)". It never serves
// commands, so it appears as a Mac that is never connected, and a request naming it gets mac_not_connected.
import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  DeviceApprovalsReplySchema, DevicePairingAppViewSchema, DevicePairingIssueReplySchema, type DeviceApprovalStatement,
} from "@zeros/protocol/device-commands";
import { LOCAL_COMMANDS_FEATURE, LocalCommandRegistrationReplySchema, type LocalCommandDevice } from "@zeros/protocol/local-commands";
import { previewControlPlaneBase } from "../electron/dev-workos-auth-policy";
import type { ApproverKeys } from "../electron/local-commands/approver-key";
import { DeviceControlError, type DeviceControl } from "../electron/local-commands/control";
import { AppDeviceApprovals, DeviceApprovalError, type DeviceApprovalDecision, type DeviceApprovalShown } from "../electron/local-commands/device-approvals";
import { AppDevicePairing, DevicePairingError } from "../electron/local-commands/device-pairing";
import type { DeviceBinding, VerifiedCliAccount } from "./cli-account";
import { ApproverBusyError, openApproverStore, type ApproverRecord, type ApproverSigner, type ApproverStore } from "./cli-approver-store";
import { shownText } from "../shared/machine-text";
import type { SealedKeyStoreDeps } from "./engine/host/sealed-key-store";

export const APPROVER_USAGE = [
  "       zeros machine approver pair --workspace <id> --chat <id> --preview zd-<id>/<lease>   (Dev previews only)",
  "       zeros machine approver list --preview zd-<id>/<lease>",
  "       zeros machine approver approve|always|deny <request-id> --preview zd-<id>/<lease>",
  "       zeros machine approver forget --preview zd-<id>/<lease>",
];

export type ApproverAccount = Pick<VerifiedCliAccount, "accountId" | "sessionId"> & Partial<Pick<VerifiedCliAccount, "base" | "approverRequest">>;
export type ApproverDeps = {
  out: (line: string) => void;
  /** Asks the person at this terminal; absent without one. */
  prompt?: (question: string) => Promise<string>;
  home: string;
  approverStore?: SealedKeyStoreDeps;
  computerName?: () => string;
  pollMs?: number;
  wait?: (ms: number) => Promise<unknown>;
  now?: () => number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A chat id as the pairing route takes it: 1 to 256 characters, none of them a control character. */
const validChatId = (value: string) => value.length >= 1 && value.length <= 256 && [...value].every(character => character.charCodeAt(0) >= 32 && character !== "\u007f");
const keyId = (publicKey: string) => createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex");

/** True only for a Zeros Dev preview's own control plane base, as the CLI login resolves it. */
export function devPreviewBase(base: string | undefined): boolean {
  if (!base) return false;
  try { return previewControlPlaneBase(new URL(base)) === base; } catch { return false; }
}

/** The Dev approver's name, bounded like a device name. */
export function approverName(host: string): string {
  const cleaned = [...host.normalize("NFC")].filter(character => character.charCodeAt(0) >= 32 && character !== "\u007f").join("").trim();
  return `${(cleaned || "Computer").slice(0, 100).trim()} (Dev approver)`;
}

type Send = NonNullable<VerifiedCliAccount["approverRequest"]>;
type Control = Pick<DeviceControl, "pairingIssue" | "pairingRead" | "pairingReveal" | "pairingConfirm" | "pairingCancel" | "deviceApprovals" | "deviceApprove">;

/** The app's DeviceControl calls, over the CLI login's approver routes. A registration the server no longer knows is
 * registered again once, then the call is retried. */
function approverControl(send: Send, current: () => DeviceBinding, reregister: () => Promise<DeviceBinding>): Control {
  const call = async <T>(method: "GET" | "POST" | "DELETE", path: string, schema: z.ZodType<T> | null, body?: unknown): Promise<T> => {
    let reply = await send(method, path, body, current());
    if (reply.status === 409 && reply.code === "device_registration_changed") reply = await send(method, path, body, await reregister());
    if (reply.status >= 300) throw new DeviceControlError(reply.status, reply.code ?? "unavailable");
    if (!schema) return undefined as T;
    const parsed = schema.safeParse(reply.data);
    if (!parsed.success) throw new DeviceControlError(reply.status, "invalid_response");
    return parsed.data;
  };
  const pairing = (workspaceId: string, pairingId?: string, action?: string) =>
    `/v1/cloud-v2/workspaces/${workspaceId}/device-pairings${pairingId ? `/${pairingId}` : ""}${action ? `/${action}` : ""}`;
  return {
    pairingIssue: (_device, workspaceId, body) => call("POST", pairing(workspaceId), DevicePairingIssueReplySchema, body),
    pairingRead: (_device, workspaceId, pairingId) => call("GET", pairing(workspaceId, pairingId), DevicePairingAppViewSchema),
    pairingReveal: (_device, workspaceId, pairingId, body) => call("POST", pairing(workspaceId, pairingId, "nonce"), DevicePairingAppViewSchema, body),
    pairingConfirm: (_device, workspaceId, pairingId, body) => call("POST", pairing(workspaceId, pairingId, "confirm"), DevicePairingAppViewSchema, body),
    pairingCancel: (_device, workspaceId, pairingId) => call<void>("DELETE", pairing(workspaceId, pairingId), null),
    deviceApprovals: () => call("GET", "/v1/cloud-v2/device-approvals", DeviceApprovalsReplySchema),
    deviceApprove: (_device, workspaceId, requestId, statement: DeviceApprovalStatement) => call("POST",
      `/v1/cloud-v2/workspaces/${workspaceId}/device-approvals/${requestId}`, z.object({ requestId: z.string().uuid(), decision: z.string() }).strict(), statement),
  } as Control;
}

/** Every field the signature covers, in full and escaped, and the ids it binds. Names the server sends are not signed,
 * so none are shown: the workspace and chat appear by id. */
function describe(view: DeviceApprovalShown): string[] {
  const { input } = view;
  return [
    `Request ${view.requestId}, waiting until ${view.approvalDeadline}`,
    `  Computer: ${shownText(view.machine.name)} (${view.machine.platform}, ${view.machine.shell} shell), machine ${view.machine.id}`,
    `  Workspace ${view.workspace.id}, chat ${shownText(view.chat.id)}`,
    `  Command: ${shownText(input.command)}`,
    `  Folder: ${input.cwd === null ? "the computer's home folder" : shownText(input.cwd)}`,
    `  Timeout: ${input.timeoutMs} ms`,
    ...input.description === null ? [] : [`  Description: ${shownText(input.description)}`],
    ...input.reason === null ? [] : [`  Reason: ${shownText(input.reason)}`],
    ...input.extendedTimeoutReason === null ? [] : [`  Longer timeout because: ${shownText(input.extendedTimeoutReason)}`],
  ];
}

const DECISIONS: Record<string, DeviceApprovalDecision> = { approve: "approve", always: "approve_always", deny: "deny" };

/** `args`: what follows `zeros machine approver`, without `--preview`. Returns the exit code. */
export async function runDevApprover(args: readonly string[], preview: string, lease: string, login: ApproverAccount, deps: ApproverDeps): Promise<number> {
  const { out } = deps;
  // The control plane's own check refuses nothing here; this one keeps the approver to Dev previews whatever the login.
  if (!devPreviewBase(login.base) || !login.approverRequest) {
    out("The Dev approver works only against a Zeros Dev preview.");
    return 1;
  }
  const send = login.approverRequest;
  const [verb, ...rest] = args;
  const flag = (name: string) => { const index = rest.indexOf(name); return index >= 0 ? rest.splice(index, 2)[1] : undefined; };
  let store: ApproverStore;
  try { store = openApproverStore(deps.home, lease, deps.approverStore); } catch (error) {
    if (error instanceof ApproverBusyError) { out(error.message); return 1; }
    throw error;
  }
  try {
    const state = await store.read();
    if (state.kind === "damaged" || state.kind === "retry") { out(state.message); return 1; }
    if (verb === "forget" && rest.length === 0) return await forget(state.kind === "ready" ? state : null);
    if (state.kind === "ready" && state.record.accountId !== login.accountId) {
      out(`This preview's Dev approver belongs to another Zeros account. Run zeros machine approver forget --preview ${preview} first.`);
      return 1;
    }
    let approver: { record: ApproverRecord; signer: ApproverSigner } | null = state.kind === "ready" ? state : null;
    const register = async (): Promise<DeviceBinding> => {
      const self = approver!;
      const deviceId = self.record.device?.deviceId ?? randomUUID();
      const reply = await send("PUT", `/v1/cloud-v2/devices/${deviceId}`, { requestId: randomUUID(),
        name: approverName((deps.computerName ?? hostname)()), capabilities: [LOCAL_COMMANDS_FEATURE] });
      const parsed = LocalCommandRegistrationReplySchema.safeParse(reply.data);
      if (reply.status !== 200 || !parsed.success) throw new DeviceControlError(reply.status, reply.code ?? "unavailable");
      const { deviceId: id, registrationId, instanceId } = parsed.data.device;
      self.record = { ...self.record, device: { deviceId: id, registrationId, instanceId } };
      store.save(self.record);
      return self.record.device!;
    };
    const ready = async () => {
      approver ??= await store.create(login.accountId);
      if (!approver.record.device) await register();
      const self = approver;
      const device = (): LocalCommandDevice => ({ ...self.record.device!, name: "Dev approver", capabilities: [LOCAL_COMMANDS_FEATURE] });
      const keys: ApproverKeys = {
        load: async accountId => accountId === self.record.accountId ? self.signer : null,
        loadOrCreate: async accountId => { if (accountId !== self.record.accountId) throw new Error("Another account"); return self.signer; },
        forget: () => {},
      };
      const control = approverControl(send, () => self.record.device!, register);
      const session = () => ({ accountId: login.accountId, sessionId: login.sessionId });
      return { device, keys, control, session };
    };

    if (verb === "pair" && rest.length === 4) {
      const workspaceId = flag("--workspace"), chat = flag("--chat");
      if (!workspaceId || !UUID.test(workspaceId) || !chat || !validChatId(chat) || rest.length) { out(APPROVER_USAGE.join("\n")); return 2; }
      if (!deps.prompt) { out("Pairing needs a person at this terminal to compare codes. Run it in an interactive terminal."); return 2; }
      const parts = await ready();
      const pairing = new AppDevicePairing({ control: parts.control as DeviceControl, keys: () => parts.keys, session: parts.session, device: parts.device });
      return await pair(pairing, workspaceId, chat, deps.prompt);
    }
    const decision = verb ? DECISIONS[verb] : undefined;
    if ((verb === "list" && rest.length === 0) || (decision && rest.length === 1 && UUID.test(rest[0]!))) {
      if (!approver) { out("This preview has no Dev approver yet. Pair a computer with zeros machine approver pair first."); return 1; }
      const parts = await ready();
      const approvals = new AppDeviceApprovals({ control: parts.control as DeviceControl, keys: () => parts.keys, session: parts.session,
        device: parts.device, ...(deps.now && { now: deps.now }) });
      const { shown: listed } = await approvals.list();
      if (verb === "list") {
        if (!listed.length) out("No commands are waiting for approval.");
        for (const view of listed) for (const line of describe(view)) out(line);
        return 0;
      }
      const view = listed.find(entry => entry.requestId === rest[0]);
      if (!view) { out("That request isn't waiting for approval. Run zeros machine approver list to see what is."); return 1; }
      for (const line of describe(view)) out(line);
      if (decision !== "deny") {
        if (!deps.prompt) { out("Approving needs a person at this terminal. Run it in an interactive terminal."); return 2; }
        const word = decision === "approve_always" ? "always" : "yes";
        const what = decision === "approve_always" ? "approve this and Always allow this computer to run commands without asking" : "approve this command";
        if ((await deps.prompt(`Type ${word} to ${what}: `)).trim() !== word) { out("Nothing was sent."); return 1; }
      }
      await approvals.decide(view.requestId, decision!);
      out(decision === "deny" ? "Denied. The computer will not run it." : "Approved. The computer checks this approval itself before it runs the command.");
      return 0;
    }
    out(APPROVER_USAGE.join("\n"));
    return 2;
  } catch (error) {
    if (error instanceof DevicePairingError || error instanceof DeviceApprovalError) { out(error.message); return 1; }
    if (error instanceof DeviceControlError) { out(`Zeros refused: ${error.code} (${error.status}).`); return 1; }
    throw error;
  } finally { store.release(); }

  async function pair(pairing: AppDevicePairing, workspaceId: string, chatId: string, prompt: (question: string) => Promise<string>): Promise<number> {
    const issued = await pairing.issue(workspaceId, chatId);
    out(`On the computer to pair, run: zeros connect ${issued.code} --preview ${preview}`);
    out(`The code works once, until ${issued.expiresAt}.`);
    const expires = Date.parse(issued.expiresAt), now = deps.now ?? Date.now, wait = deps.wait ?? sleep, every = deps.pollMs ?? 2_000;
    let view = await pairing.read(workspaceId, issued.pairingId);
    while (!view.comparisonCode) {
      if (view.state === "cancelled" || view.state === "expired" || now() > expires) { out("The pairing ended before the computer entered the code."); return 1; }
      await wait(every);
      view = await pairing.read(workspaceId, issued.pairingId);
    }
    out(`Computer: ${shownText(view.machine!.name)} (${view.machine!.platform}, ${view.machine!.shell} shell)`);
    out(`Comparison code: ${view.comparisonCode}`);
    if ((await prompt("Does the computer show the same comparison code? Type yes to pair: ")).trim() !== "yes") {
      await pairing.cancel(workspaceId, issued.pairingId).catch(() => {});
      out("Pairing cancelled.");
      return 1;
    }
    view = await pairing.confirm(workspaceId, issued.pairingId, view.comparisonCode);
    while (view.state !== "confirmed") {
      if (view.state === "cancelled" || view.state === "expired" || now() > expires) { out("The pairing ended before the computer confirmed it."); return 1; }
      await wait(every);
      view = await pairing.read(workspaceId, issued.pairingId);
    }
    out(`Paired. The computer trusts this Dev approver for commands in workspace ${workspaceId}.`);
    return 0;
  }

  async function forget(state: { record: ApproverRecord } | null): Promise<number> {
    if (!state) { out("This preview has no Dev approver."); return 0; }
    // Server side first, while the registration still exists: the key stops verifying and computers drop the pin.
    const device = state.record.device;
    if (device) {
      const id = keyId(state.record.publicKey);
      const revoked = await send("DELETE", `/v1/cloud-v2/device-approvers/${id}`, undefined, device).catch(() => null);
      // No reply at all is a failure too: the person should know computers still hold the pin (harmless once the key is gone).
      if (!revoked || (revoked.status !== 204 && revoked.status !== 404))
        out(`Zeros didn't revoke the approver key (${revoked ? revoked.code ?? revoked.status : "no reply"}). Paired computers keep it until they are paired again.`);
      await send("DELETE", `/v1/cloud-v2/devices/${device.deviceId}`, undefined, device).catch(() => null);
    }
    store.forget();
    out("Forgot this preview's Dev approver.");
    return 0;
  }
}
