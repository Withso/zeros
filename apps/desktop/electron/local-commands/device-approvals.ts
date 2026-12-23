// This app as an approver of a paired machine's commands. Main lists the person's waiting requests, keeps exactly what
// it was given for each, and signs a decision with the account's approver key (approver-key.ts), which the machine pinned
// at pairing. The control plane relays the statement; the machine verifies it against the request it holds.
//
// What is signed is computed here from the fields this app shows, never from anything the control plane says the
// digest is: the request's own command, folder, timeout, description, reason and extended-timeout reason, the machine's
// platform and shell, the machine's challenge, and the request and its workspace, chat and machine ids. A control plane
// that shows this app one command and delivers another to the machine gets a signature the machine refuses.
//
// Every field the digest covers must be shown to the person in full before they decide: escaped like the CLI's shownText
// (controls, escape sequences, bidirectional overrides made visible), never truncated, never summarised.
//
// The view's workspace name and title, chat title and machine name are not signed; only the ids are. The window puts the
// question in the chat those ids name, and names a workspace it knows from its own list.
//
// A command for another Cloud workspace of the person waits in the same list, unsigned: the control plane decides that one
// itself, from the signed-in app's answer to exactly the view it sent (its digest).
import { createHash } from "node:crypto";
import {
  deviceApprovalInput, deviceApprovalInputMessage, deviceApprovalMessage, type DeviceApprovalElsewhere, type DeviceApprovalInput, type DeviceApprovalStatement,
  type DeviceApprovalView,
} from "@zeros/protocol/device-commands";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import type { WorkspaceCommandApprovalView } from "@zeros/protocol/workspace-commands";
import type { ApproverKeys } from "./approver-key";
import type { DeviceControl } from "./control";

type Control = Pick<DeviceControl, "deviceApprovals" | "deviceApprove" | "workspaceCommandAnswer">;
export type DeviceApprovalDecision = "approve" | "approve_always" | "deny";

/** A refusal main explains; `code` is closed. */
export class DeviceApprovalError extends Error {
  constructor(readonly code: "signed_out" | "not_ready" | "unknown" | "no_key", message: string) { super(message); }
}

/** One waiting request as the person sees it: every field the signature's digest covers, in full. */
export type DeviceApprovalShown = { requestId: string; workspace: DeviceApprovalView["workspace"]; chat: DeviceApprovalView["chat"];
  machine: DeviceApprovalView["machine"]; input: DeviceApprovalInput; approvalDeadline: string };

export class AppDeviceApprovals {
  /** Per account: the views last listed, exactly as received. A decision signs only one of these. */
  private readonly listed = new Map<string, Map<string, DeviceApprovalView>>();
  private readonly workspaces = new Map<string, Map<string, WorkspaceCommandApprovalView>>();

  constructor(private readonly deps: {
    control: Control;
    keys(): ApproverKeys;
    session(): { accountId: string; sessionId: string } | null;
    device(): LocalCommandDevice | undefined;
    now?(): number;
  }) {}

  private ready() {
    const session = this.deps.session();
    if (!session) throw new DeviceApprovalError("signed_out", "Sign in to approve commands.");
    const device = this.deps.device();
    if (!device) throw new DeviceApprovalError("not_ready", "This app isn't connected to Zeros yet. Try again in a moment.");
    return { session, device };
  }

  /** The person's waiting requests: those this app may answer, each as it is shown and signed, and where the others wait. */
  async list(): Promise<{ shown: DeviceApprovalShown[]; workspaces: WorkspaceCommandApprovalView[]; elsewhere: DeviceApprovalElsewhere[] }> {
    const { session, device } = this.ready();
    const { approvals, workspaces = [], elsewhere = [] } = await this.deps.control.deviceApprovals(device);
    this.listed.set(session.accountId, new Map(approvals.map(view => [view.requestId, view])));
    this.workspaces.set(session.accountId, new Map(workspaces.map(view => [view.requestId, view])));
    return { shown: approvals.map(view => this.shown(view)), workspaces, elsewhere };
  }

  private shown(view: DeviceApprovalView): DeviceApprovalShown {
    return { requestId: view.requestId, workspace: view.workspace, chat: view.chat, machine: view.machine,
      input: deviceApprovalInput(view.input, view.machine), approvalDeadline: view.approvalDeadline };
  }

  /** Answers for the view as this app listed it; Zeros refuses the answer if the request is another by then. */
  private async answer(view: WorkspaceCommandApprovalView, decision: DeviceApprovalDecision): Promise<void> {
    if (decision === "approve_always") throw new Error("A command for another workspace is approved once.");
    const { session, device } = this.ready();
    await this.deps.control.workspaceCommandAnswer(device, view.workspace.id, view.requestId, { decision, digest: view.digest });
    this.workspaces.get(session.accountId)?.delete(view.requestId);
  }

  /** Signs `decision` over the request as this app listed and showed it, and sends it. The machine runs a command only if
   * it holds the same input and challenge. */
  async decide(requestId: string, decision: DeviceApprovalDecision): Promise<void> {
    const { session, device } = this.ready();
    const other = this.workspaces.get(session.accountId)?.get(requestId);
    if (other) return this.answer(other, decision);
    const view = this.listed.get(session.accountId)?.get(requestId);
    if (!view) throw new DeviceApprovalError("unknown", "This request is no longer waiting. Refresh and try again.");
    const signer = await this.deps.keys().load(session.accountId);
    if (!signer) throw new DeviceApprovalError("no_key", "This app has no approver key. Pair the device again from a Cloud chat.");
    // The digest of exactly what is shown, computed here.
    const inputDigest = createHash("sha256").update(deviceApprovalInputMessage(this.shown(view).input)).digest("hex");
    const issuedAt = new Date(this.deps.now?.() ?? Date.now()).toISOString();
    const signature = signer.sign(deviceApprovalMessage({ decision, userId: session.accountId, machineId: view.machine.id, requestId,
      workspaceId: view.workspace.id, chatId: view.chat.id, inputDigest, challenge: view.challenge, issuedAt }));
    const statement: DeviceApprovalStatement = { decision, issuedAt, approverKeyId: createHash("sha256").update(Buffer.from(signer.publicKey, "base64url")).digest("hex"),
      signature };
    await this.deps.control.deviceApprove(device, view.workspace.id, requestId, statement);
    this.listed.get(session.accountId)?.delete(requestId);
  }
}
