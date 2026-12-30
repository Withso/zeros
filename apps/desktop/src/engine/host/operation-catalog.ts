import { PREVIEW_READS, PREVIEW_SERVER_READS } from "@zeros/protocol/remote-previews";
import { REMOTE_SCRIPT_CHANGES, REMOTE_SCRIPT_READS } from "@zeros/protocol/remote-scripts";
import {
  REMOTE_EXCLUDED_OPERATIONS, type OperationCatalog, type UnsupportedOperation,
} from "@zeros/protocol/remote-operation-catalog";
import { HOST_AGENT_CHANGES, HOST_AGENT_READS } from "@zeros/protocol/remote-host-agents";
import { HOST_GITHUB_CHANGES } from "@zeros/protocol/remote-host-github";
import { HOST_SPACES_READS } from "@zeros/protocol/remote-host-spaces";
import { HOST_UPDATE_CHANGES, HOST_UPDATE_READS } from "@zeros/protocol/remote-host-update";
import { ATTACHMENT_CHANGES, ATTACHMENT_READS } from "../../../shared/remote-attachment-contract";
import { checkoutReads, checkoutWrites } from "../../../shared/remote-checkout-contract";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "./operation-params";

/**
 * The revision this host serves, where it is above 1 (`REMOTE_OPERATION_REVISIONS`
 * says what each means). Raised with the handler that serves it, never before:
 * a client then sends params an earlier handler would ignore.
 */
export const HOST_OPERATION_REVISIONS: Readonly<Record<string, number>> = Object.freeze({
  "repository.prepare": 2,
  "git.target": 3,
  "workspace.list": 2,
  "workspace.archive": 2,
  "workspace.restore": 2,
  "workspace.setupInfo": 2,
  "workspace.rerunSetup": 2,
  "git.merge": 2, "git.abort": 2, "git.continue": 2, "git.fetch": 2, "git.push": 2,
  "git.branches": 2, "git.tagList": 2, "git.diff": 2, "git.status": 3, "git.clean": 2, "workspace.access": 2, "agent.handover": 3, "agent.handoverApart": 3, AGENT_SET_MODEL: 2, AGENT_CANCEL: 2,
  "chats.queue": 5,
  "chats.agent": 2,
  AGENT_PROMPT: 6, AGENT_STEER: 3,
  AGENT_UNQUEUE: 2,
  "handout.open": 5,
  "agent.handoverState": 2,
  "workspace.create": 2,
  "hostUpdate.start": 2, "hostUpdate.show": 2,
  "agents.list": 3,
  "hostAgents.list": 3,
  PTY_CREATE: 2, PTY_KILL: 2, PTY_LIST: 2,
});

type Missing = Pick<UnsupportedOperation, "reason" | "detail">;
const absent: Missing = { reason: "not-in-this-version" };
const notSetUp = (detail: string): Missing => ({ reason: "not-set-up", detail });

/** What a host may lack, the operations that need it, and how a client is told. */
export const HOST_FEATURE_OPERATIONS = {
  handovers: { missing: absent, operations: ["agent.handover", "agent.handoverApart"] },
  handouts: { missing: absent, operations: ["handout.open", "handout.press", "handout.answer"] },
  handedWork: { missing: absent, operations: ["agent.handoverState", "agent.handoverStop"] },
  automation: { missing: absent, operations: ["hostAutomation.show", "hostAutomation.set"] },
  standingGithub: { missing: absent, operations: [...Object.keys(HOST_GITHUB_CHANGES), "hostGithub.show"] },
  approvals: { missing: absent, operations: ["hostApprovals.list", "hostApprovals.remove"] },
  previews: { missing: absent, operations: [...Object.keys(PREVIEW_READS), ...Object.keys(PREVIEW_SERVER_READS)] },
  scripts: { missing: absent, operations: [...Object.keys(REMOTE_SCRIPT_CHANGES), ...Object.keys(REMOTE_SCRIPT_READS)] },
  publishing: { missing: notSetUp("github"), operations: ["git.fetch", "git.push", "git.merge", "hostGithub.projects"] },
  preparation: { missing: notSetUp("clone-folder"), operations: ["repository.prepare", "repository.cancelPrepare"] },
  terminals: { missing: absent, operations: ["PTY_CREATE"] },
  /** Without it a terminal opens, but not with a command. */
  terminalCommands: { missing: absent, operations: [] },
  /** Also for a provider's sign-in terminal, on a host that opens no other. */
  terminalUse: { missing: absent, operations: ["PTY_WRITE", "PTY_RESIZE", "PTY_KILL", "PTY_LIST"] },
  names: { missing: absent, operations: ["workspace.rename", "chats.rename", "workspace.setStatus"] },
  archive: { missing: absent, operations: ["workspace.archive", "workspace.restore"] },
  rewinds: { missing: absent, operations: ["chats.rewind", "chats.undoRewind"] },
  agents: { missing: absent, operations: ["agents.list"] },
  chatAgent: { missing: absent, operations: ["chats.agent"] },
  choices: { missing: absent, operations: ["AGENT_SET_MODE", "AGENT_SET_MODEL"] },
  signIn: { missing: absent, operations: ["AGENT_SIGN_IN", "AGENT_SIGN_IN_LINK", "AGENT_SIGN_IN_CANCEL", "agents.signIn"] },
  hostAgents: { missing: absent, operations: [...Object.keys(HOST_AGENT_CHANGES), ...Object.keys(HOST_AGENT_READS)] },
  hostUpdate: { missing: absent, operations: [...Object.keys(HOST_UPDATE_CHANGES), ...Object.keys(HOST_UPDATE_READS)] },
  /** No host opens a space yet. */
  hostSpaces: { missing: absent, operations: Object.keys(HOST_SPACES_READS) },
  storedHistory: { missing: { reason: "not-on-this-placement" }, operations: ["chats.history", "chats.historyChanges"] },
  history: { missing: absent, operations: ["messages.window", "messages.search", "chats.titleSeeds", "chats.summariesForFolder"] },
  attachments: { missing: absent, operations: [...Object.keys(ATTACHMENT_CHANGES), ...Object.keys(ATTACHMENT_READS)] },
  checkoutReads: { missing: absent, operations: Object.keys(checkoutReads) },
  checkoutWrites: { missing: absent, operations: Object.keys(checkoutWrites) },
} as const satisfies Record<string, { missing: Missing; operations: readonly string[] }>;
export type HostFeature = keyof typeof HOST_FEATURE_OPERATIONS;

/** The same for every caller: what a person may do is decided when they ask for it. */
export function hostOperationCatalog(features: ReadonlySet<HostFeature>): OperationCatalog {
  const missing = new Map<string, Missing>();
  for (const [feature, { missing: why, operations }] of Object.entries(HOST_FEATURE_OPERATIONS))
    if (!features.has(feature as HostFeature)) for (const operation of operations) if (!missing.has(operation)) missing.set(operation, why);
  return { operations: [
    ...[...Object.keys(HOST_OPERATION_PARAMS), ...Object.keys(HOST_READ_PARAMS)].map(operation => {
      const row = { operation, revision: operation === "PTY_CREATE" && !features.has("terminalCommands") ? 1 : HOST_OPERATION_REVISIONS[operation] ?? 1 };
      const why = missing.get(operation);
      return why ? { ...row, state: "unavailable" as const, ...why } : { ...row, state: "available" as const };
    }),
    ...REMOTE_EXCLUDED_OPERATIONS.map(operation => ({ operation, revision: 1, state: "unavailable" as const, reason: "not-on-this-placement" as const })),
  ] };
}
