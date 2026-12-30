import { remoteGithubSigned } from "@zeros/protocol/remote-github";
import { HostGithubAccess, pullRequestDigest } from "../github-access";
import type { HostGithubStanding } from "../github-standing";
import { generateDeviceKey } from "../device-keys";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { agentModelThere, type AgentHandover, type RemoteAutomation } from "@zeros/protocol/agent-handover";
import { automationAllowing, type HostAutomation } from "@zeros/protocol/remote-host-automation";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { RemoteChatQueueSchema, RemoteMessageEventSchema, RemoteQueueEventSchema } from "@zeros/protocol/remote-authority";
import {
  canonicalRemoteOperationInput,
  remoteHostOperationPermission,
  REMOTE_OPERATIONS,
  RemoteGrantSchema,
  type RemoteDestination,
  type RemoteEventScope,
  type RemoteGrant,
  type RemotePrincipal,
} from "@zeros/protocol/remote-host";
import type Database from "better-sqlite3";
import {
  HostAdapter, HOST_IMPLEMENTED_OPERATIONS, hostDiagnosticCategory,
  type HostAnswerResponse, type HostDiagnostic, type HostDiffView, type HostEnginePort, type HostChatView, type RemoteHostEvent,
} from "../adapter";
import { PERMISSION_RESPONSE_TIMEOUT_MS } from "../../agents/adapters/shared/constants";
import { CHECKOUT_REFUSALS, CheckoutRefused, CheckoutUncertain } from "../../../../shared/remote-checkout-contract";
import { TransferStopped } from "../publish-branch";
import { HostWorkspaceBindings } from "../bindings";
import { EDIT_FIXTURE_SCRIPT, FixtureProvider, type FixtureStep } from "../fixture-provider";
import { HostFixtureEdits, HostTranscript } from "../transcript";
import { openHostStateDb, recoverInterruptedReceipts } from "../host-db";
import { HostReceiptLedger } from "../receipt-ledger";
import { HostAutomationChoices } from "../automation";
import { HostRewinds } from "../rewinds";
import { HostHandovers } from "../handovers";
import type { HostPromptChoice } from "../agent-sessions";
import { WorkspaceLimitReached } from "../host-directory";
import { SqlitePromptStore, SqliteTranscriptSenders } from "../prompt-store";
import type { HostAccessDirectory, HostWorkspaceSharing } from "../workspace-access";
import { hostTurnLimits } from "../turn-limits";
import { HostPromptQueue } from "../prompt-queue";

vi.mock("../turn-limits", async load => {
  const real = await load<typeof import("../turn-limits")>();
  return { ...real, hostTurnLimits: vi.fn(real.hostTurnLimits) };
});

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = uuid(1), PROFILE = uuid(2), ME = uuid(3), OTHER = uuid(4);
const NOW = 1_800_000_000_000;
/** The adapter's clock; a test may move it, and it is reset after each one. */
const clock = { now: NOW };
const sha256 = (input: string) => createHash("sha256").update(input).digest("hex");
const me: RemotePrincipal = { hostId: HOST, profileId: PROFILE, controllerId: ME, grantEpoch: 1 };
const other: RemotePrincipal = { hostId: HOST, profileId: PROFILE, controllerId: OTHER, grantEpoch: 1 };

const grantFor = (controllerId: string, repositories: RemoteGrant["repositories"], change: Partial<RemoteGrant> = {}) =>
  RemoteGrantSchema.parse({ hostId: HOST, profileId: PROFILE, controllerId, epoch: 1, issuedAt: NOW - 1000, repositories, ...change });

const COMMAND: RemoteGrant["repositories"][string] = ["read", "create-workspace", "run-agent", "edit", "terminal"];
const ALL: RemoteGrant["repositories"][string] = ["read", "create-workspace", "run-agent"];

/** An in-memory engine whose agent is the fixture provider. */
class FakePort implements HostEnginePort {
  calls: string[] = [];
  workspaces = new Map<string, { repositoryId: string; branch: string }>();
  /** Native workspaces whose create journal is still open. */
  incomplete = new Set<string>();
  chats = new Map<string, HostChatView & { native: string }>();
  tombstones = new Set<string>();
  retired = new Set<string>();
  /** A call named here waits for the promise before it does its work. */
  hold: Partial<Record<string, Promise<unknown>>> = {};
  /** A call named here throws a host-path error instead of answering. */
  explode = new Set<string>();
  /** Runs where the real port awaits its ownership lookup, before the last check. */
  beforeStart?: () => unknown;
  provider: FixtureProvider;
  /** Prompts the provider raised, and those raised by a start that then failed. */
  raised = 0;
  raisedDuringFailedStart = 0;
  private allocated = 0;
  private created = 0;
  constructor(onEvent: (event: Parameters<HostAdapter["onAgentEvent"]>[0]) => void, script?: readonly FixtureStep[]) {
    this.provider = new FixtureProvider(event => {
      if (event.kind === "permission" || event.kind === "question") this.raised += 1;
      if (event.kind === "text") onEvent({ kind: "text", turnId: event.turnId, text: event.text });
      else if (event.kind === "done") onEvent({ kind: "done", turnId: event.turnId, stopReason: event.stopReason });
      else if (event.kind === "permission")
        onEvent({ kind: "permission", turnId: event.turnId, providerRequestId: event.requestId, title: event.title, ...(event.needs ? { needs: event.needs } : {}) });
      else if (event.kind === "edit") onEvent({ kind: "edit", turnId: event.turnId, providerRequestId: event.requestId, path: event.path });
      else onEvent({ kind: "question", turnId: event.turnId, providerRequestId: event.requestId, prompt: event.prompt });
    }, script);
  }
  /** What a diff read returns, and every write the fixture edit made or refused. */
  diffView: HostDiffView = { files: [], patch: "", truncated: false };
  writes: Array<{ providerRequestId: string; outcome: "written" | "refused" | "uncertain" }> = [];
  declined: string[] = [];
  /** The outcome the port reports for an authorized write. */
  writeOutcome: "written" | "uncertain" = "written";
  /** Called between the port's own checks and the write, as a slow containment proof would be. */
  beforeAuthorize: () => void | Promise<void> = () => undefined;
  async diff(native: string) {
    await this.step("diff");
    return this.workspaces.has(native) ? this.diffView : null;
  }
  async writeFixtureFile(input: {
    nativeWorkspaceId: string; repositoryId: string; providerRequestId: string;
    verify?: () => boolean; authorize: () => boolean; settle?: (outcome: "written" | "refused" | "uncertain") => void;
  }) {
    await this.step("writeFixtureFile");
    await this.beforeAuthorize();
    const verified = this.workspaces.has(input.nativeWorkspaceId) && (input.verify?.() ?? true);
    // The final check must run no repository verification (in the real port, Git).
    const approvals = this.approvals;
    const authorized = verified && input.authorize();
    this.approvalsInAuthorize += this.approvals - approvals;
    const outcome = authorized ? this.writeOutcome : "refused" as const;
    this.writes.push({ providerRequestId: input.providerRequestId, outcome });
    input.settle?.(outcome);
    this.provider.completeEdit(input.providerRequestId, outcome);
    return outcome;
  }
  declineFixtureEdit(providerRequestId: string) {
    this.declined.push(providerRequestId);
    this.provider.completeEdit(providerRequestId, "refused");
  }
  /** Permissions the host never offered for want of a capability. */
  capabilityRefusals: string[] = [];
  refuseForCapability(providerRequestId: string) {
    this.capabilityRefusals.push(providerRequestId);
    this.provider.refuseForCapability(providerRequestId);
  }
  private async step(name: string) {
    this.calls.push(name);
    await this.hold[name];
    if (this.explode.has(name)) throw new Error(`EACCES: /Users/me/zeros/workspaces/${name}`);
  }
  allocateNativeWorkspaceId() {
    this.allocated += 1;
    return `ws_${(0xabc000 + this.allocated).toString(16)}-task-${this.allocated}`;
  }
  async createWorkspace(input: { nativeWorkspaceId: string; repositoryId: string; baseBranch?: string }) {
    await this.step("createWorkspace");
    this.created += 1;
    this.workspaces.set(input.nativeWorkspaceId, { repositoryId: input.repositoryId, branch: `task-${this.created}` });
    await this.hold["createWorkspace:after"];
    if (this.explode.has("createWorkspace:after")) throw new Error("/Users/me/zeros: interrupted");
    return { nativeWorkspaceId: input.nativeWorkspaceId };
  }
  /** Native workspaces that exist but were not made by their reservation's create. */
  foreign = new Set<string>();
  /** Repositories whose verification throws, as a moved checkout does. */
  unavailable = new Set<string>();
  async workspaceCreation(reservation: { nativeWorkspaceId: string; repositoryId: string }) {
    if (this.unavailable.has(reservation.repositoryId)) throw new Error("/Users/me/zeros: repository moved");
    const native = reservation.nativeWorkspaceId;
    if (this.incomplete.has(native)) return "incomplete" as const;
    const found = this.workspaces.get(native);
    if (!found) return "absent" as const;
    return found.repositoryId === reservation.repositoryId && !this.foreign.has(native) ? "complete" as const : "unverified" as const;
  }
  /** Repository verifications so far, those made inside an edit's final check, and a hook each one runs. */
  approvals = 0;
  approvalsInAuthorize = 0;
  onApproval: () => void = () => undefined;
  repositoryApproved(repositoryId: string) {
    this.approvals += 1;
    this.onApproval();
    return !this.retired.has(repositoryId);
  }
  /** A getWorkspace for the named native workspace waits for the promise. */
  holdWorkspace = new Map<string, Promise<unknown>>();
  async getWorkspace(native: string) {
    await this.step("getWorkspace");
    await this.holdWorkspace.get(native);
    const found = this.workspaces.get(native);
    // Extra host-only fields must never reach a controller.
    return found ? { branch: found.branch, title: null, status: "ready", worktreePath: `/Users/me/zeros/workspaces/${native}`, id: native } as never : null;
  }
  async chatWorkspace(chatId: string) {
    await this.hold.chatWorkspace;
    return this.chats.get(chatId)?.native ?? null;
  }
  async listChats(native: string) {
    await this.step("listChats");
    return [...this.chats.values()].filter(chat => chat.native === native)
      .map(chat => ({ ...chat, folder: `/Users/me/zeros/workspaces/${native}` }) as never);
  }
  async upsertChatIfOwnedOrAbsent(native: string, chat: { chatId: string; title?: string; agentId?: string }) {
    await this.step("upsertChat");
    // One synchronous check-and-write, like the engine's immediate transaction.
    const existing = this.chats.get(chat.chatId);
    if (existing && existing.native !== native) return { status: "foreign" as const };
    if (!existing && this.tombstones.has(chat.chatId)) return { status: "tombstoned" as const };
    const row = { chatId: chat.chatId, title: chat.title ?? existing?.title ?? null, agentId: chat.agentId ?? "fixture", updatedAt: NOW, native };
    this.chats.set(chat.chatId, row);
    return { status: "saved" as const, chat: { ...row, folder: `/Users/me/${native}` } as never };
  }
  chatProvider(chatId: string) { return this.chats.get(chatId)?.agentId ?? null; }
  async startTurn(input: { chatId: string; turnId: string; prompt: string; authorize: () => boolean; dispatch?: () => boolean }) {
    this.calls.push("startTurn");
    await this.beforeStart?.();
    if (!input.authorize() || input.dispatch?.() === false) return false;
    const before = this.raised;
    this.provider.start({ sessionId: input.chatId, turnId: input.turnId, prompt: input.prompt });
    if (this.explode.has("startTurn")) this.raisedDuringFailedStart += this.raised - before;
    if (this.explode.has("startTurn")) throw new Error("/Users/me/zeros: provider exited");
    await this.hold.startTurn;
    return true;
  }
  steerTurn = vi.fn(async () => "steered" as const);
  forgetSession = vi.fn((_chatId: string) => true);
  async cancelTurn(input: { chatId: string; turnId: string }) {
    await this.step("cancelTurn");
    return { cancelled: this.provider.cancel(input.chatId, input.turnId) };
  }
  async answer(input: { providerRequestId: string; kind: "permission" | "question"; response: HostAnswerResponse }) {
    await this.step("answer");
    return this.provider.answer(input.providerRequestId, input.kind, input.response);
  }
}

const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  clock.now = NOW;
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(
  grants: Record<string, RemoteGrant | undefined> = { [ME]: grantFor(ME, { web: ALL }) },
  reuse?: { dir: string; port: FakePort; sink: { adapter?: HostAdapter } },
  script?: readonly FixtureStep[],
  access?: HostAccessDirectory,
  workspaceScope?: (id: string) => "created" | "repository" | undefined,
  queue = false,
  github?: HostGithubAccess,
) {
  const dir = reuse?.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-adapter-"));
  if (!reuse) dirs.push(dir);
  const bootId = randomUUID();
  const db = openHostStateDb(path.join(dir, "host.db"), { bootId, now: () => NOW });
  handles.push(db);
  const ledger = new HostReceiptLedger(db, bootId);
  const bindings = new HostWorkspaceBindings(db, () => NOW);
  const events: Array<{ scope: RemoteEventScope; event: RemoteHostEvent }> = [];
  const sink: { adapter?: HostAdapter } = reuse?.sink ?? {};
  const port = reuse?.port ?? new FakePort(event => sink.adapter?.onAgentEvent(event), script);
  const transcript = new HostTranscript(db, () => NOW, queue ? new SqliteTranscriptSenders(db) : undefined);
  const edits = new HostFixtureEdits(db, () => NOW);
  const diagnostics: HostDiagnostic[] = [];
  const adapter = sink.adapter = new HostAdapter({
    github,
    promptStore: queue ? new SqlitePromptStore(db) : undefined, handovers: queue ? new HostHandovers(db) : undefined, automation: queue ? new HostAutomationChoices(db) : undefined,
    hostId: HOST, profileId: PROFILE, ledger, bindings, port, workspaceScope, ...(access ? { access } : {}),
    grant: controllerId => grants[controllerId], publish: (scope, event) => events.push({ scope, event }),
    digest: sha256, now: () => clock.now, transcript, rewinds: queue ? new HostRewinds(db, new SqliteTranscriptSenders(db), () => NOW) : undefined, fixtureEdits: edits,
    diagnostic: entry => diagnostics.push(entry),
  });
  if (queue) adapter.recoverPrompts();
  return { adapter, port, bindings, ledger, events, grants, db, dir, sink, transcript, edits, diagnostics };
}

let ops = 100;
function request(operation: string, destination: RemoteDestination, params: unknown, principal = me, operationId = uuid(ops++)) {
  const unsigned = { operationId, principal, destination, operation };
  return { input: { ...unsigned, payloadDigest: sha256(canonicalRemoteOperationInput(unsigned, params)) }, params };
}

const repo = (repositoryId = "web"): RemoteDestination => ({ kind: "repository", hostId: HOST, repositoryId });
const ws = (workspaceId: string): RemoteDestination => ({ kind: "workspace", hostId: HOST, workspaceId });

async function createWorkspace(host: ReturnType<typeof setup>, repositoryId = "web") {
  const { input, params } = request("workspace.create", repo(repositoryId), { baseBranch: "main" });
  const result = await host.adapter.operate(me, input, params);
  if (!result.ok) throw new Error(`create failed: ${result.reason}`);
  return (result.result as { workspaceId: string }).workspaceId;
}

async function createChat(host: ReturnType<typeof setup>, workspaceId: string, chatId = randomUUID()) {
  const { input, params } = request("chats.upsert", ws(workspaceId), { chat: { chatId, title: "Hello" } });
  const result = await host.adapter.operate(me, input, params);
  if (!result.ok) throw new Error(`chat failed: ${result.reason}`);
  return chatId;
}

const NATIVE_OR_PATH = /ws_[0-9a-f]{6}|\/Users\/|worktree|folder/;

describe("host adapter", () => {
  it("serves exactly the narrow proof and denies every other registered operation without touching the engine", async () => {
    expect(HOST_IMPLEMENTED_OPERATIONS).toEqual([
      "AGENT_BACKGROUND_TASK_OUTPUT", "AGENT_CANCEL", "AGENT_COMPACT", "AGENT_PROMPT", "AGENT_RESUME_QUEUE", "AGENT_SET_MODE", "AGENT_SET_MODEL",
      "AGENT_SIGN_IN", "AGENT_SIGN_IN_CANCEL", "AGENT_SIGN_IN_LINK", "AGENT_STEER", "AGENT_STOP_BACKGROUND_TASK", "AGENT_UNQUEUE", "PTY_CREATE",
      "PTY_KILL", "PTY_LIST", "PTY_RESIZE", "PTY_WRITE", "agent.handover", "agent.handoverApart", "agent.handoverState", "agent.handoverStop", "agents.list", "agents.signIn", "chats.agent", "chats.attach", "chats.attachment", "chats.attachments", "chats.createChild", "chats.detach", "chats.history", "chats.historyChanges", "chats.list", "chats.queue", "chats.rename", "chats.rewind",
      "chats.summariesForFolder", "chats.titleSeeds", "chats.undoRewind", "chats.upsert", "checkout.create", "checkout.delete", "checkout.list", "checkout.read",
      "checkout.rename", "checkout.upload", "checkout.write", "git.abort", "git.blame", "git.branches", "git.changeCounts", "git.changeLineCounts",
      "git.checkoutBranch", "git.cherryPick", "git.clean", "git.commit", "git.continue", "git.createBranch", "git.deleteBranch", "git.diff",
      "git.discard", "git.discardHunk", "git.fetch", "git.hasChanges", "git.listAllBranches", "git.log", "git.merge", "git.push", "git.rebase",
      "git.remoteBranches", "git.renameBranch", "git.reset", "git.restore", "git.revert", "git.setTarget", "git.show", "git.stage", "git.stageHunk", "git.stashApply",
      "git.stashDrop", "git.stashList", "git.stashPop", "git.stashSave", "git.status", "git.tagCreate", "git.tagDelete", "git.tagList", "git.target", "git.unstage",
      "git.unstageHunk", "handout.answer", "handout.open", "handout.press", "hostAgents.allow", "hostAgents.cancel", "hostAgents.install", "hostAgents.list", "hostAgents.resize", "hostAgents.signIn", "hostAgents.signInCancel", "hostAgents.signInLink",
      "hostAgents.signInState", "hostAgents.terminal", "hostAgents.write", "hostApprovals.list", "hostApprovals.remove", "hostAutomation.set", "hostAutomation.show", "hostGithub.allow", "hostGithub.end", "hostGithub.projects", "hostGithub.show", "hostSpaces.show", "hostUpdate.cancel", "hostUpdate.show", "hostUpdate.start", "mcp.gateway.status", "mcp.resolveComposed", "messages.search", "messages.window", "previews.open", "previews.servers", "repository.cancelPrepare", "repository.prepare", "workspace.access", "workspace.archive", "workspace.create",
      "workspace.createFromBranch", "workspace.get", "workspace.list", "workspace.reassign", "workspace.rename", "workspace.rerunSetup", "workspace.restore",
      "workspace.runInfo", "workspace.runLog", "workspace.setStatus", "workspace.setupInfo", "workspace.share", "workspace.startRun", "workspace.stopRun", "workspace.stopSetup",
    ]);
    for (const name of HOST_IMPLEMENTED_OPERATIONS)
      expect(Object.hasOwn(REMOTE_OPERATIONS, name) || remoteHostOperationPermission(name) !== undefined, name).toBe(true);
    const host = setup();
    const workspaceId = await createWorkspace(host);
    host.port.calls = [];
    for (const name of Object.keys(REMOTE_OPERATIONS).filter(name => !HOST_IMPLEMENTED_OPERATIONS.includes(name))) {
      const destination = REMOTE_OPERATIONS[name] === "create-workspace" ? repo() : ws(workspaceId);
      const { input, params } = request(name, destination, {});
      expect(await host.adapter.operate(me, input, params), name).toEqual({ ok: false, reason: "not-available" });
      expect(await host.adapter.read(me, { principal: me, operation: name, destination, params: {} }), name)
        .toEqual({ ok: false, reason: "not-available" });
    }
    const { input, params } = request("fs.listDir", ws(workspaceId), {});
    expect(await host.adapter.operate(me, input, params)).toEqual({ ok: false, reason: "unknown-operation" });
    expect(host.port.calls).toEqual([]);
  });

  it("opens a provider sign-in only with every grant a real agent turn takes, and names why it can't", async () => {
    const host = setup();
    const destination = ws(await createWorkspace(host));
    type Answer = { terminalId: string } | "busy" | "unsupported" | null;
    const signIn = vi.fn(async (..._args: unknown[]): Promise<Answer> => ({ terminalId: uuid(900) }));
    Object.assign(host.port, { signIn });
    const params = { provider: "codex", cols: 80, rows: 24 };
    const SIGN_IN: RemoteGrant["repositories"][string] = [...ALL, "edit", "terminal"];
    for (const missing of ["run-agent", "read", "edit", "terminal"] as const) {
      host.grants[ME] = grantFor(ME, { web: SIGN_IN.filter(capability => capability !== missing) });
      const { input } = request("AGENT_SIGN_IN", destination, params);
      expect(await host.adapter.operate(me, input, params), missing).toMatchObject({ ok: false, reason: "capability-not-granted" });
    }
    expect(signIn).not.toHaveBeenCalled();

    host.grants[ME] = grantFor(ME, { web: SIGN_IN });
    const first = request("AGENT_SIGN_IN", destination, params);
    expect(await host.adapter.operate(me, first.input, params)).toEqual({ ok: true, result: { terminalId: uuid(900) } });
    expect(signIn).toHaveBeenCalledTimes(1);
    expect(signIn.mock.calls[0]![3]).toEqual({ provider: "codex", cols: 80, rows: 24 });
    // Its terminal stays open only while the controller may still run agents and use terminals there.
    const authorized = signIn.mock.calls[0]![4] as () => boolean;
    expect(authorized()).toBe(true);
    host.grants[ME] = grantFor(ME, { web: SIGN_IN.filter(capability => capability !== "run-agent") });
    expect(authorized()).toBe(false);
    host.grants[ME] = grantFor(ME, { web: SIGN_IN });

    for (const [answer, code] of [["busy", "sign-in-busy"], ["unsupported", "sign-in-unsupported"], [null, "sign-in-unavailable"]] as const) {
      signIn.mockResolvedValueOnce(answer);
      const { input } = request("AGENT_SIGN_IN", destination, params);
      expect(await host.adapter.operate(me, input, params), String(answer)).toMatchObject({ ok: false, reason: "failed", error: { code } });
    }
    // Only the providers whose login the host runs.
    for (const provider of ["cursor", "antigravity", "fixture"]) {
      const bad = { ...params, provider };
      const { input } = request("AGENT_SIGN_IN", destination, bad);
      expect(await host.adapter.operate(me, input, bad)).toEqual({ ok: false, reason: "invalid-params" });
    }
  });

  it("starts, reads and cancels a link sign-in only with every grant a real agent turn takes, keeping its code out of the ledger", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const destination = ws(workspaceId);
    const signInId = uuid(901);
    type Started = { signInId: string; expiresAt: number } | "busy" | null;
    const signInLink = vi.fn(async (..._args: unknown[]): Promise<Started> => ({ signInId, expiresAt: NOW + 600_000 }));
    const link = { provider: "codex", url: "https://auth.openai.com/codex/device", code: "ABCD-1234" } as const;
    const signInLinkState = vi.fn((..._args: unknown[]) => ({ state: "waiting", expiresAt: NOW + 600_000, link }) as const);
    const cancelSignInLink = vi.fn((..._args: unknown[]) => true);
    Object.assign(host.port, { signInLink, signInLinkState, cancelSignInLink });
    const start = { provider: "codex" };
    const readState = () => host.adapter.read(me, { principal: me, operation: "agents.signIn", destination, params: { signInId } });
    const SIGN_IN: RemoteGrant["repositories"][string] = [...ALL, "edit", "terminal"];
    for (const missing of ["run-agent", "read", "edit", "terminal"] as const) {
      host.grants[ME] = grantFor(ME, { web: SIGN_IN.filter(capability => capability !== missing) });
      const opened = request("AGENT_SIGN_IN_LINK", destination, start);
      expect(await host.adapter.operate(me, opened.input, start), missing).toMatchObject({ ok: false, reason: "capability-not-granted" });
      const cancel = request("AGENT_SIGN_IN_CANCEL", destination, { signInId });
      expect(await host.adapter.operate(me, cancel.input, { signInId }), missing).toMatchObject({ ok: false, reason: "capability-not-granted" });
      expect(await readState(), missing).toMatchObject({ ok: false, reason: "capability-not-granted" });
    }
    expect(signInLink).not.toHaveBeenCalled();
    expect(signInLinkState).not.toHaveBeenCalled();
    expect(cancelSignInLink).not.toHaveBeenCalled();

    host.grants[ME] = grantFor(ME, { web: SIGN_IN });
    const opened = request("AGENT_SIGN_IN_LINK", destination, start);
    expect(await host.adapter.operate(me, opened.input, start)).toEqual({ ok: true, result: { signInId, expiresAt: NOW + 600_000 } });
    expect(signInLink.mock.calls[0]![3]).toBe("codex");
    const scope = { controllerId: ME, grantEpoch: 1, workspaceId, bindingGeneration: 1 };
    expect(signInLink.mock.calls[0]![2]).toEqual(scope);
    const authorized = signInLink.mock.calls[0]![4] as () => boolean;
    expect(authorized()).toBe(true);
    host.grants[ME] = grantFor(ME, { web: SIGN_IN.filter(capability => capability !== "terminal") });
    expect(authorized()).toBe(false);
    host.grants[ME] = grantFor(ME, { web: SIGN_IN });

    // The link and code are answered by the read alone, never recorded with the operation.
    expect(await readState()).toEqual({ ok: true, result: { state: "waiting", expiresAt: NOW + 600_000, link } });
    expect(signInLinkState).toHaveBeenCalledWith(scope, signInId);
    expect(host.ledger.get(opened.input.operationId)).toMatchObject({ state: "succeeded", outcome: { result: { signInId, expiresAt: NOW + 600_000 } } });
    expect(JSON.stringify(host.ledger.get(opened.input.operationId))).not.toContain("ABCD-1234");
    // Only Codex's own address reaches a controller.
    signInLinkState.mockReturnValueOnce({ state: "waiting", expiresAt: NOW, link: { ...link, url: "https://example.invalid/codex/device" } } as never);
    expect(await readState()).toMatchObject({ ok: false, reason: "failed" });

    const cancel = request("AGENT_SIGN_IN_CANCEL", destination, { signInId });
    expect(await host.adapter.operate(me, cancel.input, { signInId })).toEqual({ ok: true, result: { cancelled: true } });
    expect(cancelSignInLink).toHaveBeenCalledWith(scope, signInId);

    for (const [answer, code] of [["busy", "sign-in-busy"], [null, "sign-in-unavailable"]] as const) {
      signInLink.mockResolvedValueOnce(answer);
      const again = request("AGENT_SIGN_IN_LINK", destination, start);
      expect(await host.adapter.operate(me, again.input, start), String(answer)).toMatchObject({ ok: false, reason: "failed", error: { code } });
    }
    // Cursor's link has no code: its challenge and id are the secret, kept out of the ledger the same way.
    const challenge = "Q".repeat(43), id = "0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const cursorLink = { provider: "cursor", url: `https://cursor.com/loginDeepControl?challenge=${challenge}&uuid=${id}&mode=login&redirectTarget=sdk` } as const;
    signInLinkState.mockReturnValue({ state: "waiting", expiresAt: NOW + 600_000, link: cursorLink } as never);
    const cursor = request("AGENT_SIGN_IN_LINK", destination, { provider: "cursor" });
    expect(await host.adapter.operate(me, cursor.input, { provider: "cursor" })).toEqual({ ok: true, result: { signInId, expiresAt: NOW + 600_000 } });
    expect(signInLink.mock.calls.at(-1)![3]).toBe("cursor");
    expect(await readState()).toEqual({ ok: true, result: { state: "waiting", expiresAt: NOW + 600_000, link: cursorLink } });
    const recorded = JSON.stringify(host.ledger.get(cursor.input.operationId));
    expect(recorded).toContain(signInId);
    for (const secret of [challenge, id]) expect(recorded).not.toContain(secret);
    // Only Cursor's own address, with exactly its own parameters.
    for (const url of [cursorLink.url.replace("cursor.com", "example.invalid"), `${cursorLink.url}&next=elsewhere`]) {
      signInLinkState.mockReturnValueOnce({ state: "waiting", expiresAt: NOW, link: { provider: "cursor", url } } as never);
      expect(await readState(), url).toMatchObject({ ok: false, reason: "failed" });
    }
    // Only the providers whose login gives a link.
    for (const provider of ["claude", "opencode", "fixture"]) {
      const bad = { provider };
      const { input } = request("AGENT_SIGN_IN_LINK", destination, bad);
      expect(await host.adapter.operate(me, input, bad)).toEqual({ ok: false, reason: "invalid-params" });
    }
    expect(await host.adapter.read(me, { principal: me, operation: "agents.signIn", destination, params: { signInId: "nope" } }))
      .toEqual({ ok: false, reason: "invalid-params" });
  });

  it("refuses a choice when chat ownership resolution outlives the grant", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: [...ALL, "edit", "terminal"] }) });
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    const set = vi.fn(async () => "saved" as const);
    Object.assign(host.port, { setChatMode: set });
    const gate = deferred();
    host.port.hold.chatWorkspace = gate.promise;
    const op = request("AGENT_SET_MODE", ws(id), { chatId, modeId: "plan" });
    const result = host.adapter.operate(me, op.input, op.params);
    await flush();
    host.grants[ME] = undefined;
    gate.release();
    expect(await result).toMatchObject({ ok: false });
    expect(set).not.toHaveBeenCalled();
  });

  it("saves a chat's mode or model only with every grant a real agent turn takes, for its next turn", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const destination = ws(workspaceId);
    const chatId = await createChat(host, workspaceId);
    const mode = { chatId, modeId: "plan" };
    const model = { chatId, modelId: "claude-opus" };
    // A host that runs none of the providers' own agents has neither.
    for (const [name, params] of [["AGENT_SET_MODE", mode], ["AGENT_SET_MODEL", model]] as const) {
      const { input } = request(name, destination, params);
      expect(await host.adapter.operate(me, input, params), name).toEqual({ ok: false, reason: "not-available" });
    }
    type Saved = "saved" | "invalid" | "not-available";
    const setChatMode = vi.fn(async (..._args: unknown[]): Promise<Saved> => "saved");
    const setChatModel = vi.fn(async (..._args: unknown[]): Promise<Saved> => "saved");
    Object.assign(host.port, { setChatMode, setChatModel });
    const AGENT: RemoteGrant["repositories"][string] = [...ALL, "edit", "terminal"];
    for (const missing of ["run-agent", "read", "edit", "terminal"] as const) {
      host.grants[ME] = grantFor(ME, { web: AGENT.filter(capability => capability !== missing) });
      const { input } = request("AGENT_SET_MODE", destination, mode);
      expect(await host.adapter.operate(me, input, mode), missing).toMatchObject({ ok: false, reason: "capability-not-granted" });
    }
    expect(setChatMode).not.toHaveBeenCalled();
    host.grants[ME] = grantFor(ME, { web: AGENT });
    const set = request("AGENT_SET_MODE", destination, mode);
    expect(await host.adapter.operate(me, set.input, mode)).toEqual({ ok: true, result: { modeId: "plan", appliesTo: "next-turn" } });
    expect(setChatMode.mock.calls[0]!.slice(1, 3)).toEqual([chatId, "plan"]);
    const chosen = request("AGENT_SET_MODEL", destination, model);
    expect(await host.adapter.operate(me, chosen.input, model)).toEqual({ ok: true, result: { modelId: "claude-opus", appliesTo: "next-turn" } });
    const fallback = { chatId, modelId: null };
    const back = request("AGENT_SET_MODEL", destination, fallback);
    expect(await host.adapter.operate(me, back.input, fallback)).toEqual({ ok: true, result: { modelId: null, appliesTo: "next-turn" } });
    expect(setChatModel.mock.calls.map(call => call.slice(1, 3))).toEqual([[chatId, "claude-opus"], [chatId, null]]);
    // Its effort and speed go with a model. An app that doesn't know them names neither, and gets the answer it knows.
    const fast = { ...model, effort: "high", speed: "fast" }, usual = { ...model, effort: null, speed: "off" };
    for (const params of [fast, usual]) expect(await host.adapter.operate(me, request("AGENT_SET_MODEL", destination, params).input, params)).toEqual({ ok: true, result: { modelId: "claude-opus", appliesTo: "next-turn" } });
    expect(setChatModel.mock.calls.map(call => { const { authorize: _, ...ask } = call[3] as object & { authorize: unknown }; return ask; }))
      .toEqual([{}, {}, { effort: "high", speed: "fast" }, { effort: null, speed: "off" }]);

    for (const [answer, code] of [["invalid", "agent-choice-invalid"], ["not-available", "agent-choice-unavailable"]] as const) {
      setChatMode.mockResolvedValueOnce(answer);
      const { input } = request("AGENT_SET_MODE", destination, mode);
      expect(await host.adapter.operate(me, input, mode), answer).toMatchObject({ ok: false, reason: "failed", error: { code } });
    }
    // Only a mode some provider offers on a host, and a provider's own model id.
    for (const params of [{ chatId, modeId: "dontAsk" }, { chatId, modeId: "acceptEdits" }, { chatId, modeId: "fullAccess" }, { chatId }]) {
      const { input } = request("AGENT_SET_MODE", destination, params);
      expect(await host.adapter.operate(me, input, params), JSON.stringify(params)).toEqual({ ok: false, reason: "invalid-params" });
    }
    for (const params of [{ chatId, modelId: "has space" }, { chatId, modelId: "" }, { chatId }, { chatId, effort: "high" }, { ...model, effort: "very high" }, { ...model, speed: "slow" }, { ...model, speed: null }]) {
      const { input } = request("AGENT_SET_MODEL", destination, params);
      expect(await host.adapter.operate(me, input, params), JSON.stringify(params)).toEqual({ ok: false, reason: "invalid-params" });
    }
    // Another workspace's chat.
    const other = ws(await createWorkspace(host));
    const elsewhere = request("AGENT_SET_MODE", other, mode);
    expect(await host.adapter.operate(me, elsewhere.input, mode)).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
  });

  it("rechecks file reads at delivery and records only one change per edit operation", async () => {
    const host = setup();
    const destination = ws(await createWorkspace(host));
    const write = vi.fn(async () => ({ path: "file", digest: sha256("after") }));
    const read = vi.fn(async () => {
      host.grants[ME] = undefined;
      return { path: "file", text: "secret", digest: sha256("secret") };
    });
    Object.assign(host.port, { changeCheckout: write, readCheckout: read });
    const { input, params } = request("checkout.write", destination, { path: "file", expectedDigest: sha256("before"), text: "after" });
    expect(await host.adapter.operate(me, input, params)).toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(write).not.toHaveBeenCalled();
    expect(host.ledger.get(input.operationId)).toBeUndefined();
    host.grants[ME] = grantFor(ME, { web: [...ALL, "edit"] });
    expect(await host.adapter.operate(me, input, params)).toMatchObject({ ok: true });
    expect(await host.adapter.operate(me, input, params)).toMatchObject({ ok: true, replayed: true });
    expect(write).toHaveBeenCalledTimes(1);
    const answer = await host.adapter.read(me, { principal: me, operation: "checkout.read", destination, params: { path: "file" } });
    expect(read).toHaveBeenCalledTimes(1);
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("secret");
  });

  it("records a checkout refusal the person can fix as its own failure, and replays it", async () => {
    const host = setup();
    host.grants[ME] = grantFor(ME, { web: [...ALL, "edit", "commit-local"] });
    const destination = ws(await createWorkspace(host));
    const write = vi.fn(async () => { throw new CheckoutRefused("git-identity-missing"); });
    Object.assign(host.port, { changeCheckout: write });
    const { input, params } = request("git.continue", destination, { kind: "merge", expectedTarget: "a".repeat(40), expectedIndexFingerprint: "b".repeat(64) });
    const failed = { ok: false, reason: "failed", error: { code: "git-identity-missing", message: CHECKOUT_REFUSALS["git-identity-missing"] } };
    expect(await host.adapter.operate(me, input, params)).toEqual(failed);
    expect(host.ledger.get(input.operationId)).toMatchObject({ state: "failed" });
    expect(await host.adapter.operate(me, input, params)).toEqual(failed);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("refuses params outside each operation's whitelist before a receipt is claimed", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    host.port.calls = [];
    const cases: Array<[string, RemoteDestination, unknown]> = [
      ["workspace.create", repo(), { repoRoot: "/Users/me/web" }],
      ["workspace.create", repo(), { baseBranch: "--upload-pack=x" }],
      ["workspace.create", repo(), { agentId: "another-agent" }],
      ["chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID(), folder: "/Users/me/web" } }],
      ["chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID().toUpperCase() } }],
      ["AGENT_PROMPT", ws(workspaceId), { chatId: randomUUID(), prompt: "hi", workspaceId: "ws_abc123-web" }],
      ["AGENT_PROMPT", ws(workspaceId), { chatId: randomUUID(), prompt: "hi", cwd: "/Users/me/web" }],
      ["AGENT_CANCEL", ws(workspaceId), null],
      ["git.commit", ws(workspaceId), { message: "missing index fingerprint" }],
      ["git.stage", ws(workspaceId), { paths: ["ok", "../other"] }],
      ["git.unstage", ws(workspaceId), { paths: [] }],
      ["checkout.write", ws(workspaceId), { path: "file", text: "no hash" }],
      ["checkout.write", ws(workspaceId), { path: "file", text: "界".repeat(32769), expectedDigest: sha256("") }],
      ...["/a", "../x", "a/", "a//b", "a/./b", "dir/.GIT/config", ".zeros/state", "GIT~1/HEAD", "C:/f",
        "NUL.txt", "name:stream", "dir\\file", "name.", "name ", "name\nfile"].map(name =>
        ["checkout.write", ws(workspaceId), { path: name, text: "", expectedDigest: sha256("") }] as [string, RemoteDestination, unknown]),
      ["AGENT_CANCEL", ws(workspaceId), { chatId: randomUUID() }],
    ];
    for (const [name, destination, params] of cases) {
      const operationId = randomUUID();
      const built = request(name, destination, params ?? {}, me, operationId);
      expect(await host.adapter.operate(me, built.input, params), name).toEqual({ ok: false, reason: "invalid-params" });
      expect(host.ledger.get(operationId)).toBeUndefined();
    }
    expect(host.port.calls).toEqual([]);
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(workspaceId), params: { nativeWorkspaceId: "ws_abc123-web" } }))
      .toEqual({ ok: false, reason: "invalid-params" });
  });

  it("creates a workspace once, binds it, and replays the stored outcome for a retry", async () => {
    const host = setup();
    const built = request("workspace.create", repo(), { baseBranch: "main" });
    const first = await host.adapter.operate(me, built.input, built.params);
    expect(first.ok).toBe(true);
    const workspaceId = (first as { result: { workspaceId: string } }).result.workspaceId;
    expect(host.bindings.get(workspaceId)).toMatchObject({ repositoryId: "web", generation: 1 });
    const retry = await host.adapter.operate(me, built.input, built.params);
    expect(retry).toEqual({ ok: true, result: { workspaceId }, replayed: true });
    expect(host.port.calls.filter(call => call === "createWorkspace")).toHaveLength(1);
    expect(JSON.stringify([first, retry])).not.toMatch(NATIVE_OR_PATH);
  });

  it("starts an agent turn once for a retried operation id and refuses a changed payload", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const operationId = randomUUID();
    const built = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "fix it" }, me, operationId);
    const first = await host.adapter.operate(me, built.input, built.params);
    const retry = await host.adapter.operate(me, built.input, built.params);
    expect(first.ok && retry.ok).toBe(true);
    expect((retry as { replayed?: true }).replayed).toBe(true);
    expect(host.port.provider.invocations).toBe(1);
    const changed = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "something else" }, me, operationId);
    expect(await host.adapter.operate(me, changed.input, changed.params)).toEqual({ ok: false, reason: "payload-changed" });
    expect(host.port.provider.invocations).toBe(1);
  });

  it("derives the native workspace only from the binding and refuses a remap between claim and execute", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const binding = host.bindings.get(workspaceId)!;
    const built = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const realGet = host.bindings.get.bind(host.bindings);
    let reads = 0;
    vi.spyOn(host.bindings, "get").mockImplementation(id => {
      reads += 1;
      // The second read happens after the claim: remap the workspace in between.
      if (reads === 2) host.bindings.remap(workspaceId, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
      return realGet(id);
    });
    expect(await host.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "binding-changed" });
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.provider.invocations).toBe(0);
  });

  it("refuses a chat that belongs to another workspace and stores the refusal", async () => {
    const host = setup();
    const first = await createWorkspace(host);
    const second = await createWorkspace(host);
    const chatId = await createChat(host, first);
    host.port.calls = [];
    const prompt = request("AGENT_PROMPT", ws(second), { chatId, prompt: "go" });
    const result = await host.adapter.operate(me, prompt.input, prompt.params);
    expect(result).toEqual({ ok: false, reason: "failed", error: { code: "chat-not-in-workspace", message: "That chat belongs to another workspace." } });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toEqual(result);
    const upsert = request("chats.upsert", ws(second), { chat: { chatId, title: "steal" } });
    expect(await host.adapter.operate(me, upsert.input, upsert.params)).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    const cancel = request("AGENT_CANCEL", ws(second), { chatId, turnId: randomUUID() });
    expect(await host.adapter.operate(me, cancel.input, cancel.params)).toMatchObject({ ok: false, error: { code: "chat-not-in-workspace" } });
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.calls).not.toContain("cancelTurn");
    expect(host.port.chats.get(chatId)).toMatchObject({ native: host.bindings.get(first)!.nativeWorkspaceId, title: "Hello" });
  });

  it("lists the host's agents to Run agent in any granted repository, checked again after detection", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ["read"], api: ["run-agent"] }), [OTHER]: grantFor(OTHER, { web: ["read", "edit"] }) });
    const read = (principal: RemotePrincipal, extra: object = {}) =>
      host.adapter.read(principal, { principal, operation: "agents.list", params: {}, ...extra });
    expect(await read(me)).toEqual({ ok: false, reason: "not-available" });
    const list = { checkedAt: NOW, agents: [{ provider: "codex", installed: null, runtime: null, signIn: "unavailable", allowed: true, unavailable: ["not-installed"] }] };
    const listAgents = vi.fn(async (_params: { refresh?: boolean }) => list as never);
    Object.assign(host.port, { listAgents });
    expect(await read(me, { params: { refresh: true } })).toEqual({ ok: true, result: list });
    expect(listAgents).toHaveBeenLastCalledWith({ refresh: true }, { free: false, last: expect.any(Function) });
    expect(await read(other)).toEqual({ ok: false, reason: "capability-not-granted" });
    expect(await read(me, { destination: ws(uuid(9)) })).toEqual({ ok: false, reason: "invalid-request" });
    expect(await read(me, { params: { refresh: "yes" } })).toEqual({ ok: false, reason: "invalid-params" });
    // A grant narrowed while the host checked its agents gets nothing.
    listAgents.mockImplementationOnce(async () => {
      host.grants[ME] = grantFor(ME, { web: ["read"] });
      return list as never;
    });
    expect(await read(me)).toEqual({ ok: false, reason: "capability-not-granted" });
    host.grants[ME] = grantFor(ME, { api: ["run-agent"] }, { expiresAt: NOW - 1 });
    expect(await read(me)).toEqual({ ok: false, reason: "expired" });
    // A port answer the contract refuses (a path) is never delivered.
    host.grants[ME] = grantFor(ME, { api: ["run-agent"] });
    listAgents.mockResolvedValueOnce({ ...list, agents: [{ ...list.agents[0], executable: "/usr/bin/codex" }] } as never);
    expect(await read(me)).toMatchObject({ ok: false });
    expect(listAgents).toHaveBeenCalledTimes(3);
  });

  it("lists only granted repositories' workspaces and only the workspace's own chats, without native ids or paths", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL, api: ALL }), [OTHER]: grantFor(OTHER, { web: ["read"] }) });
    const web = await createWorkspace(host, "web");
    const api = await createWorkspace(host, "api");
    await createChat(host, web);
    const apiChat = await createChat(host, api);
    host.port.calls = [];
    const listed = await host.adapter.read(other, { principal: other, operation: "workspace.list", params: {} });
    expect(listed).toEqual({ ok: true, result: { workspaces: [{
      workspaceId: web, branch: "task-1", title: null, status: "ready", repository: { repositoryId: "web", name: "web" },
    }] } });
    expect(host.port.calls).toEqual(["getWorkspace"]);
    expect(await host.adapter.read(other, { principal: other, operation: "workspace.get", destination: ws(api) }))
      .toEqual({ ok: false, reason: "repository-not-granted" });
    expect(await host.adapter.read(other, { principal: other, operation: "chats.list", destination: ws(api) }))
      .toEqual({ ok: false, reason: "repository-not-granted" });
    const chats = await host.adapter.read(me, { principal: me, operation: "chats.list", destination: ws(api) });
    expect(chats).toEqual({ ok: true, result: { chats: [{ chatId: apiChat, title: "Hello", agentId: "fixture", updatedAt: NOW }] } });
    expect(JSON.stringify([listed, chats])).not.toMatch(NATIVE_OR_PATH);
  });

  it("delivers prompts to the turn owner only and answers them once", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ALL }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const started = await host.adapter.operate(me, prompt.input, prompt.params);
    const turnId = (started as { result: { turnId: string } }).result.turnId;
    const permission = host.events.find(entry => entry.event.kind === "permission")!;
    expect(permission.scope).toMatchObject({ kind: "permission", repositoryId: "web", turnOwnerId: ME });
    const { requestId, resolverEpoch } = permission.event as Extract<RemoteHostEvent, { kind: "permission" }>;
    const answer = (principal: RemotePrincipal, change: Record<string, unknown> = {}) => ({
      principal,
      answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission", ...change },
      response: { decision: "allow" },
    });
    expect(await host.adapter.answer(other, answer(other))).toEqual({ ok: false, reason: "not-turn-owner" });
    expect(await host.adapter.answer(me, answer(other))).toEqual({ ok: false, reason: "identity-changed" });
    expect(await host.adapter.answer(me, { ...answer(me), response: { text: "x" } })).toEqual({ ok: false, reason: "wrong-kind" });
    expect(host.port.calls).not.toContain("answer");
    expect(await host.adapter.answer(me, answer(me))).toEqual({ ok: true, result: { answered: true } });
    expect(await host.adapter.answer(me, answer(me))).toEqual({ ok: false, reason: "wrong-request" });
    expect(host.events.some(entry => entry.event.kind === "question")).toBe(true);
    expect(JSON.stringify(host.events)).not.toMatch(NATIVE_OR_PATH);
    expect(JSON.stringify(host.events)).not.toContain("fixture-request");
  });

  it("refuses answers after the workspace is remapped", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    const { requestId } = host.events.find(entry => entry.event.kind === "permission")!.event as Extract<RemoteHostEvent, { kind: "permission" }>;
    const binding = host.bindings.get(workspaceId)!;
    host.bindings.remap(workspaceId, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual({ ok: false, reason: "binding-changed" });
  });

  it("refuses a revoked or missing grant for operations, reads and answers", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    const { requestId } = host.events.find(entry => entry.event.kind === "permission")!.event as Extract<RemoteHostEvent, { kind: "permission" }>;
    host.grants[ME] = grantFor(ME, { web: ALL }, { revokedAt: NOW - 1 });
    host.port.calls = [];
    const again = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "again" });
    expect(await host.adapter.operate(me, again.input, again.params)).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(workspaceId) })).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.list" })).toEqual({ ok: false, reason: "revoked" });
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual({ ok: false, reason: "revoked" });
    delete host.grants[ME];
    expect(await host.adapter.operate(me, again.input, again.params)).toEqual({ ok: false, reason: "revoked" });
    expect(host.port.calls).toEqual([]);
  });

  it("reports a turn in its workspace until it finishes, after the workspace was retired too", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const binding = host.bindings.get(workspaceId)!;
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    expect(host.adapter.hasTurnIn(binding.nativeWorkspaceId)).toBe(true);
    expect(host.adapter.hasTurnIn("ws_def456-elsewhere")).toBe(false);
    expect(host.bindings.retire(binding)).toBe(true);
    expect(host.adapter.hasTurnIn(binding.nativeWorkspaceId)).toBe(true);
    expect(host.port.provider.cancel(chatId, turnId)).toBe(true);
    await vi.waitFor(() => expect(host.adapter.hasTurnIn(binding.nativeWorkspaceId)).toBe(false));
  });

  it("is quiet for an update by day only a while after the last turn, and while no agent left anything running", async () => {
    const host = setup(), workspaceId = await createWorkspace(host), chatId = await createChat(host, workspaceId), at = clock.now;
    onTestFinished(() => { clock.now = at; });
    let left = false;
    Object.assign(host.port, { leftSomething: async () => left });
    expect(await host.adapter.quietForUpdate()).toBe(true);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    clock.now += 60 * 60_000;
    expect(await host.adapter.quietForUpdate()).toBe(false);
    host.port.provider.cancel(chatId, turnId);
    await vi.waitFor(() => expect(host.adapter.idleForUpdate()).toBe(true));
    expect(await host.adapter.quietForUpdate()).toBe(false);
    clock.now += 5 * 60_000;
    expect(await host.adapter.quietForUpdate()).toBe(true);
    left = true;
    expect(await host.adapter.quietForUpdate()).toBe(false);
  });

  it("cancels a running fixture turn and refuses a session that is not this host's", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    const cancel = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId });
    expect(await host.adapter.operate(me, cancel.input, cancel.params)).toEqual({ ok: true, result: { cancelled: true } });
    expect(host.events.at(-1)?.event).toMatchObject({ kind: "done", stopReason: "cancelled", workspaceId, chatId });
    const stranger: RemotePrincipal = { ...me, profileId: uuid(99) };
    const foreign = request("chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID() } }, stranger);
    expect(await host.adapter.operate(stranger, foreign.input, foreign.params)).toEqual({ ok: false, reason: "wrong-host" });
  });
});

async function startTurn(host: ReturnType<typeof setup>, workspaceId: string, chatId: string, principal = me) {
  const { input, params } = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" }, principal);
  const result = await host.adapter.operate(principal, input, params);
  if (!result.ok) throw new Error(`prompt failed: ${result.reason}`);
  return (result.result as { turnId: string }).turnId;
}

const permissionOf = (host: ReturnType<typeof setup>, turnId: string) =>
  host.events.find(entry => entry.event.kind === "permission" && entry.event.turnId === turnId)!.event as Extract<RemoteHostEvent, { kind: "permission" }>;

/** Settles once every promise queued so far has run. */
const flush = () => new Promise(resolve => setImmediate(resolve));

const deferred = () => {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
};

describe("host adapter cancel", () => {
  it("still answers and stops a turn after its owner's access grew under the same epoch", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    const { requestId } = permissionOf(host, turnId);
    host.grants[ME] = grantFor(ME, { web: ALL, docs: ALL });
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toMatchObject({ ok: true });
    const next = await startTurn(host, workspaceId, await createChat(host, workspaceId));
    host.grants[ME] = grantFor(ME, { web: ALL, docs: ALL, api: ALL });
    const chat = permissionOf(host, next).chatId;
    const cancel = request("AGENT_CANCEL", ws(workspaceId), { chatId: chat, turnId: next });
    expect(await host.adapter.operate(me, cancel.input, cancel.params)).toMatchObject({ ok: true, result: { cancelled: true } });
  });

  it("refuses to let another equally authorized controller cancel a turn", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ALL }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    host.port.calls = [];
    const cancel = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId }, other);
    expect(await host.adapter.operate(other, cancel.input, cancel.params))
      .toEqual({ ok: false, reason: "failed", error: { code: "turn-not-owned", message: "That turn belongs to another controller or workspace." } });
    expect(host.port.calls).not.toContain("cancelTurn");
    expect(host.port.provider.running(chatId)).toBe(true);
  });

  it("refuses a cancel from the owner under a re-issued grant", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    host.grants[ME] = grantFor(ME, { web: ALL }, { epoch: 2 });
    const later = { ...me, grantEpoch: 2 };
    const cancel = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId }, later);
    expect(await host.adapter.operate(later, cancel.input, cancel.params)).toMatchObject({ ok: false, error: { code: "turn-not-owned" } });
    expect(host.port.provider.running(chatId)).toBe(true);
  });

  it("never lets a delayed Stop for an earlier turn cancel its successor", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const first = await startTurn(host, workspaceId, chatId);
    const stopFirst = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId: first });
    expect(await host.adapter.operate(me, stopFirst.input, stopFirst.params)).toEqual({ ok: true, result: { cancelled: true } });
    const second = await startTurn(host, workspaceId, chatId);

    // The same Stop arriving late replays; a new Stop naming the old turn cancels nothing.
    expect(await host.adapter.operate(me, stopFirst.input, stopFirst.params)).toEqual({ ok: true, result: { cancelled: true }, replayed: true });
    const late = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId: first });
    expect(await host.adapter.operate(me, late.input, late.params)).toEqual({ ok: true, result: { cancelled: false } });
    expect(host.port.provider.running(chatId)).toBe(true);

    // A Stop for the first turn already inside the engine when the second starts also misses it.
    const gate = deferred();
    const third = await (async () => {
      const stopSecond = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId: second });
      expect(await host.adapter.operate(me, stopSecond.input, stopSecond.params)).toEqual({ ok: true, result: { cancelled: true } });
      return startTurn(host, workspaceId, chatId);
    })();
    host.port.hold.cancelTurn = gate.promise;
    const racing = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId: third });
    const pending = host.adapter.operate(me, racing.input, racing.params);
    await flush();
    // The turn the Stop named ends on its own and a fourth starts before the engine handles the Stop.
    host.port.provider.cancel(chatId, third);
    const fourth = await startTurn(host, workspaceId, chatId);
    gate.release();
    expect(await pending).toEqual({ ok: true, result: { cancelled: false } });
    expect(host.port.provider.running(chatId)).toBe(true);
    expect(host.events.some(entry => entry.event.kind === "done" && entry.event.turnId === fourth)).toBe(false);
  });
});

describe("host adapter access across engine calls", () => {
  it("gives a concurrently created absent chat id to exactly one workspace", async () => {
    const host = setup();
    const one = await createWorkspace(host);
    const two = await createWorkspace(host);
    const chatId = randomUUID();
    const gate = deferred();
    host.port.hold.upsertChat = gate.promise;
    const a = request("chats.upsert", ws(one), { chat: { chatId, title: "A" } });
    const b = request("chats.upsert", ws(two), { chat: { chatId, title: "B" } });
    const results = Promise.all([host.adapter.operate(me, a.input, a.params), host.adapter.operate(me, b.input, b.params)]);
    await flush();
    gate.release();
    const [ra, rb] = await results;
    expect([ra.ok, rb.ok].filter(Boolean)).toHaveLength(1);
    expect([ra, rb].find(result => !result.ok)).toMatchObject({ error: { code: "chat-not-in-workspace" } });
    expect(host.port.chats.get(chatId)!.title).toBe(ra.ok ? "A" : "B");
  });

  it("refuses a deleted chat id and keeps it deleted", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = randomUUID();
    host.port.tombstones.add(chatId);
    const upsert = request("chats.upsert", ws(workspaceId), { chat: { chatId } });
    expect(await host.adapter.operate(me, upsert.input, upsert.params))
      .toEqual({ ok: false, reason: "failed", error: { code: "chat-unavailable", message: "That chat id can't be used in this workspace." } });
    expect(host.port.chats.has(chatId)).toBe(false);
  });

  it("returns no stale result when the grant is revoked while a read waits on the engine", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    await createChat(host, workspaceId);
    for (const operation of ["workspace.get", "chats.list", "workspace.list"] as const) {
      host.grants[ME] = grantFor(ME, { web: ALL });
      const gate = deferred();
      host.port.hold[operation === "chats.list" ? "listChats" : "getWorkspace"] = gate.promise;
      const pending = host.adapter.read(me, { principal: me, operation, ...(operation === "workspace.list" ? {} : { destination: ws(workspaceId) }) });
      await flush();
      host.grants[ME] = grantFor(ME, { web: ALL }, { revokedAt: NOW - 1 });
      gate.release();
      expect(await pending, operation).toEqual({ ok: false, reason: "revoked" });
      host.port.hold = {};
    }
  });

  it("leaves a workspace out of a list when it is remapped while the list waits on the engine", async () => {
    const host = setup();
    const keep = await createWorkspace(host);
    const moved = await createWorkspace(host);
    const gate = deferred();
    host.port.hold.getWorkspace = gate.promise;
    const pending = host.adapter.read(me, { principal: me, operation: "workspace.list" });
    await flush();
    const binding = host.bindings.get(moved)!;
    host.bindings.remap(moved, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
    gate.release();
    const result = await pending;
    expect(result.ok && (result.result as { workspaces: Array<{ workspaceId: string }> }).workspaces.map(w => w.workspaceId)).toEqual([keep]);
  });

  it("verifies each repository once while collecting a list and once at delivery, not once per workspace", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL, api: ALL }) });
    for (const repositoryId of ["web", "web", "web", "api"]) await createWorkspace(host, repositoryId);
    const approved = vi.spyOn(host.port, "repositoryApproved");
    const listed = await host.adapter.read(me, { principal: me, operation: "workspace.list" });
    expect(listed.ok && (listed.result as { workspaces: unknown[] }).workspaces).toHaveLength(4);
    expect(approved.mock.calls.map(([id]) => id).sort()).toEqual(["api", "api", "web", "web"]);
  });

  it("revalidates every collected row before a list returns, not only the row being read", async () => {
    for (const change of ["remap", "retire", "narrow"] as const) {
      const host = setup({ [ME]: grantFor(ME, { web: ALL, api: ALL }) });
      await createWorkspace(host, "web");
      await createWorkspace(host, "api");
      // The list reads in binding order: hold the later row, change the earlier one.
      const [a, b] = host.bindings.list(HOST, PROFILE);
      const first = a.workspaceId, second = b.workspaceId;
      const gate = deferred();
      host.port.holdWorkspace.set(b.nativeWorkspaceId, gate.promise);
      host.port.calls = [];
      const pending = host.adapter.read(me, { principal: me, operation: "workspace.list" });
      await flush();
      // The first row is already collected; the second read is still waiting.
      expect(host.port.calls.filter(call => call === "getWorkspace")).toHaveLength(2);
      if (change === "remap") {
        const binding = host.bindings.get(first)!;
        host.bindings.remap(first, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: a.repositoryId });
      } else if (change === "retire") {
        host.port.retired.add(a.repositoryId);
      } else {
        host.grants[ME] = grantFor(ME, { [b.repositoryId]: ALL });
      }
      gate.release();
      const result = await pending;
      expect(result.ok && (result.result as { workspaces: Array<{ workspaceId: string }> }).workspaces.map(w => w.workspaceId), change)
        .toEqual([second]);
    }
  });

  it("starts nothing when the workspace is remapped during the chat ownership lookup", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const gate = deferred();
    host.port.hold.chatWorkspace = gate.promise;
    const operationId = randomUUID();
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" }, me, operationId);
    const pending = host.adapter.operate(me, prompt.input, prompt.params);
    await flush();
    const binding = host.bindings.get(workspaceId)!;
    host.bindings.remap(workspaceId, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
    gate.release();
    expect(await pending).toEqual({ ok: false, reason: "binding-changed" });
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.provider.invocations).toBe(0);
    expect(host.ledger.get(operationId)).toMatchObject({ state: "failed", outcome: { error: { code: "access-changed" } } });
  });

  it("keeps a turn the host started but withholds its result and events after the grant is revoked", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const gate = deferred();
    host.port.hold.startTurn = gate.promise;
    const operationId = randomUUID();
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" }, me, operationId);
    const pending = host.adapter.operate(me, prompt.input, prompt.params);
    await flush();
    host.grants[ME] = grantFor(ME, { web: ALL }, { revokedAt: NOW - 1 });
    gate.release();
    expect(await pending).toEqual({ ok: false, reason: "revoked" });
    expect(host.port.provider.running(chatId)).toBe(true);
    expect(host.ledger.get(operationId)).toMatchObject({ state: "succeeded" });
  });

  it("publishes nothing from a turn whose workspace was remapped", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    const before = host.events.length;
    const binding = host.bindings.get(workspaceId)!;
    host.bindings.remap(workspaceId, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
    const { requestId } = permissionOf(host, turnId);
    host.bindings.remap(workspaceId, binding.generation + 1, { nativeWorkspaceId: binding.nativeWorkspaceId, repositoryId: "web" });
    // Back on the same native workspace, but a newer generation: still not this turn's mapping.
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual({ ok: false, reason: "binding-changed" });
    host.port.provider.cancel(chatId, turnId);
    expect(host.events).toHaveLength(before);
  });

  it("refuses a retired repository for operations, replays and reads", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const create = request("workspace.create", repo(), {});
    expect((await host.adapter.operate(me, create.input, create.params)).ok).toBe(true);
    host.port.retired.add("web");
    host.port.calls = [];
    expect(await host.adapter.operate(me, create.input, create.params)).toEqual({ ok: false, reason: "repository-unavailable" });
    const again = request("workspace.create", repo(), {});
    expect(await host.adapter.operate(me, again.input, again.params)).toEqual({ ok: false, reason: "repository-unavailable" });
    const chat = request("chats.upsert", ws(workspaceId), { chat: { chatId: randomUUID() } });
    expect(await host.adapter.operate(me, chat.input, chat.params)).toEqual({ ok: false, reason: "repository-unavailable" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(workspaceId) }))
      .toEqual({ ok: false, reason: "repository-unavailable" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.list" })).toEqual({ ok: true, result: { workspaces: [] } });
    expect(host.port.calls).toEqual([]);
  });
});

describe("host adapter receipts and failures", () => {
  it("replays a failed receipt as failed, whatever its stored outcome holds", async () => {
    const host = setup();
    for (const outcome of [undefined, { result: { workspaceId: uuid(77) } }]) {
      const operationId = randomUUID();
      const built = request("workspace.create", repo(), {}, me, operationId);
      host.ledger.claim({
        operationId, controllerId: ME, hostId: HOST, profileId: PROFILE, payloadDigest: built.input.payloadDigest,
        target: { kind: "repository", repositoryId: "web" }, state: "accepted", recordedAt: NOW,
      });
      host.ledger.settle(operationId, "failed", NOW, outcome);
      expect(await host.adapter.operate(me, built.input, built.params)).toEqual({
        ok: false, reason: "failed", error: { code: "host-operation-failed", message: "The host could not complete this operation." },
      });
    }
    expect(host.port.calls).toEqual([]);
  });

  it("turns read and answer exceptions into fixed errors without host paths", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    const fixed = { ok: false, reason: "failed", error: { code: "host-operation-failed", message: "The host could not complete this operation." } };
    host.port.explode.add("getWorkspace").add("listChats").add("answer");
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(workspaceId) })).toEqual(fixed);
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.list" })).toEqual(fixed);
    expect(await host.adapter.read(me, { principal: me, operation: "chats.list", destination: ws(workspaceId) })).toEqual(fixed);
    const { requestId } = permissionOf(host, turnId);
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual(fixed);
  });

  it("publishes nothing for a provider that raises a prompt and then fails to start", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const before = host.events.length;
    host.port.explode.add("startTurn");
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    // The prompt the provider raised while starting, and the end of the turn,
    // reach no controller: a failed start leaves nothing to answer.
    expect(host.port.raisedDuringFailedStart).toBeGreaterThan(0);
    expect(host.events.slice(before)).toEqual([]);
    expect(host.port.provider.running(chatId)).toBe(false);
  });

  it("delivers what a provider raised while starting once the start succeeds", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    expect(permissionOf(host, turnId).requestId).toBeTruthy();
  });

  it("ends a turn whose answer could not be delivered, so the same chat can be used again", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    const { requestId } = permissionOf(host, turnId);
    host.port.explode.add("answer");
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId, kind: "permission" },
      response: { decision: "allow" },
    })).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    host.port.explode.delete("answer");
    // The provider no longer holds the turn, and its end reached the owner.
    expect(host.port.provider.running(chatId)).toBe(false);
    expect(host.events.some(entry => entry.event.kind === "done" && entry.event.turnId === turnId)).toBe(true);
    const next = await startTurn(host, workspaceId, chatId);
    const cancel = request("AGENT_CANCEL", ws(workspaceId), { chatId, turnId: next });
    expect(await host.adapter.operate(me, cancel.input, cancel.params)).toEqual({ ok: true, result: { cancelled: true } });
    expect(await startTurn(host, workspaceId, chatId)).toBeTruthy();
  });

  it("ends a turn whose provider failed after starting, so the same chat can be used again", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.port.explode.add("startTurn");
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    host.port.explode.delete("startTurn");
    expect(host.port.provider.running(chatId)).toBe(false);
    // Nothing from a turn the controller was never told about is published as done.
    expect(host.events.some(entry => entry.event.kind === "done")).toBe(false);
    const next = await startTurn(host, workspaceId, chatId);
    const { requestId } = permissionOf(host, next);
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch: 1, turnId: next, kind: "permission" },
      response: { decision: "allow" },
    })).toEqual({ ok: true, result: { answered: true } });
  });

  it("delivers the actual permission decision and question text to the provider", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    const destination = { hostId: HOST, workspaceId };
    const { requestId } = permissionOf(host, turnId);
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination, requestId, resolverEpoch: 1, turnId, kind: "permission" }, response: { decision: "deny" },
    })).toEqual({ ok: true, result: { answered: true } });
    const question = host.events.find(entry => entry.event.kind === "question")!.event as Extract<RemoteHostEvent, { kind: "question" }>;
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination, requestId: question.requestId, resolverEpoch: 1, turnId, kind: "question" }, response: { text: "Install" },
    })).toEqual({ ok: true, result: { answered: true } });
    expect(host.port.provider.received).toEqual([
      { turnId, kind: "permission", answer: { decision: "deny" } },
      { turnId, kind: "question", answer: { text: "Install" } },
    ]);
    const texts = host.events.flatMap(entry => entry.event.kind === "text" ? [entry.event.text] : []);
    expect(texts).toEqual(expect.arrayContaining(["Permission denied.", "Answer: Install"]));
  });
});

describe("host adapter creation crash safety", () => {
  it("reports unknown after a crash between the native create and the binding, then binds on reconcile", async () => {
    const first = setup();
    first.port.hold["createWorkspace:after"] = new Promise(() => {});
    const operationId = randomUUID();
    const built = request("workspace.create", repo(), { baseBranch: "main" }, me, operationId);
    void first.adapter.operate(me, built.input, built.params);
    await flush();
    expect(first.port.workspaces.size).toBe(1);
    // The host restarts; the engine kept the finished workspace.
    const restarted = setup(first.grants, { dir: first.dir, port: first.port, sink: first.sink });
    expect(restarted.ledger.get(operationId)).toMatchObject({ state: "unknown" });
    expect(await restarted.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(await restarted.adapter.reconcileReservations()).toEqual({ bound: 1, abandoned: 0, unresolved: 0 });
    const [binding] = restarted.bindings.list(HOST, PROFILE);
    expect(binding).toMatchObject({ repositoryId: "web", generation: 1, nativeWorkspaceId: [...first.port.workspaces.keys()][0] });
    expect(await restarted.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(await restarted.adapter.reconcileReservations()).toEqual({ bound: 0, abandoned: 0, unresolved: 0 });
    expect(first.port.calls.filter(call => call === "createWorkspace")).toHaveLength(1);
  });

  it("leaves an unfinished create for the administrator and abandons one that left nothing", async () => {
    const first = setup();
    first.port.hold.createWorkspace = new Promise(() => {});
    const a = request("workspace.create", repo(), {});
    const b = request("workspace.create", repo(), {});
    void first.adapter.operate(me, a.input, a.params);
    void first.adapter.operate(me, b.input, b.params);
    await flush();
    expect(first.port.workspaces.size).toBe(0);
    const restarted = setup(first.grants, { dir: first.dir, port: first.port, sink: first.sink });
    const [ra] = first.bindings.unboundReservations(HOST, PROFILE);
    first.port.incomplete.add(ra.nativeWorkspaceId);
    expect(await restarted.adapter.reconcileReservations()).toEqual({ bound: 0, abandoned: 1, unresolved: 1 });
    expect(restarted.bindings.unboundReservations(HOST, PROFILE).map(r => r.operationId)).toEqual([ra.operationId]);
    expect(restarted.bindings.list(HOST, PROFILE)).toEqual([]);
  });

  it("keeps a moved repository's create unresolved while another repository's create is bound", async () => {
    const first = setup({ [ME]: grantFor(ME, { web: ALL, api: ALL }) });
    first.port.hold["createWorkspace:after"] = new Promise(() => {});
    for (const repositoryId of ["web", "api"]) {
      const built = request("workspace.create", repo(repositoryId), {});
      void first.adapter.operate(me, built.input, built.params);
    }
    await flush();
    expect(first.port.workspaces.size).toBe(2);
    const restarted = setup(first.grants, { dir: first.dir, port: first.port, sink: first.sink });
    first.port.unavailable.add("web");
    expect(await restarted.adapter.reconcileReservations()).toEqual({ bound: 1, abandoned: 0, unresolved: 1 });
    expect(restarted.bindings.list(HOST, PROFILE).map(binding => binding.repositoryId)).toEqual(["api"]);
    expect(restarted.bindings.unboundReservations(HOST, PROFILE).map(r => r.repositoryId)).toEqual(["web"]);
  });

  it("reports unknown when the engine fails a create it can't prove finished or absent", async () => {
    const host = setup();
    host.port.explode.add("createWorkspace:after");
    const operationId = randomUUID();
    const built = request("workspace.create", repo(), {}, me, operationId);
    // The workspace row exists but the engine's journal is still open.
    const native = "ws_abc001-task-1";
    host.port.incomplete.add(native);
    expect(await host.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(host.ledger.get(operationId)).toMatchObject({ state: "unknown" });
    expect(host.bindings.list(HOST, PROFILE)).toEqual([]);
    expect(host.bindings.unboundReservations(HOST, PROFILE)).toMatchObject([{ operationId, nativeWorkspaceId: native }]);
    expect(host.diagnostics).toEqual([{ operationId, operation: "workspace.create", stage: "engine-create", category: "UNEXPECTED", outcome: "unknown" }]);
  });

  it("never binds a workspace the engine can't prove this reservation made", async () => {
    const host = setup();
    host.port.explode.add("createWorkspace:after");
    const operationId = randomUUID();
    const built = request("workspace.create", repo(), {}, me, operationId);
    // Say the engine refused because a workspace with the reserved id already
    // existed: the row is someone else's, so nothing may be bound to it.
    host.port.foreign.add("ws_abc001-task-1");
    expect(await host.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(host.bindings.list(HOST, PROFILE)).toEqual([]);
    expect(await host.adapter.reconcileReservations()).toEqual({ bound: 0, abandoned: 0, unresolved: 1 });
    expect(host.bindings.list(HOST, PROFILE)).toEqual([]);
  });

  it("reports unknown, not failed, when the binding write fails after the engine created the workspace", async () => {
    const host = setup();
    const operationId = randomUUID();
    const built = request("workspace.create", repo(), {}, me, operationId);
    const bind = vi.spyOn(host.bindings, "bindReservation").mockImplementationOnce(() => { throw new Error("SQLITE_BUSY"); });
    expect(await host.adapter.operate(me, built.input, built.params)).toEqual({ ok: false, reason: "outcome-unknown" });
    expect(host.ledger.get(operationId)).toMatchObject({ state: "unknown" });
    expect(host.diagnostics).toEqual([{ operationId, operation: "workspace.create", stage: "bind", category: "UNEXPECTED", outcome: "unknown" }]);
    bind.mockRestore();
    expect(await host.adapter.reconcileReservations()).toEqual({ bound: 1, abandoned: 0, unresolved: 0 });
    expect(host.bindings.list(HOST, PROFILE)).toHaveLength(1);
  });

  it("keeps the reserved ids fixed in the host database", async () => {
    const host = setup();
    await createWorkspace(host);
    expect(() => host.db.prepare("UPDATE remote_workspace_reservations SET native_workspace_id = 'ws_def456-x'").run()).toThrow();
    expect(() => host.db.prepare("DELETE FROM remote_workspace_reservations").run()).toThrow();
  });
});

describe("host adapter status", () => {
  const receiptCount = (host: ReturnType<typeof setup>) =>
    (host.db.prepare("SELECT COUNT(*) AS n FROM remote_receipts").get() as { n: number }).n;
  /** Everything a status check must leave untouched: receipts, worktrees and provider starts. */
  const footprint = (host: ReturnType<typeof setup>) => ({
    receipts: receiptCount(host),
    worktrees: host.port.workspaces.size,
    creates: host.port.calls.filter(call => call === "createWorkspace").length,
    starts: host.port.calls.filter(call => call === "startTurn").length,
  });

  it("reports an operation that never arrived as unconfirmed, keeping its id for a retry, and does not start it", async () => {
    const host = setup();
    const before = footprint(host);
    const create = request("workspace.create", repo(), { baseBranch: "main" });
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: true, result: { state: "unconfirmed", operationId: (create.input as { operationId: string }).operationId } });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const after = footprint(host);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.status(me, prompt.input, prompt.params)).toEqual({ ok: true, result: { state: "unconfirmed", operationId: (prompt.input as { operationId: string }).operationId } });
    expect(footprint(host)).toEqual(after);
    expect(before.creates).toBe(0);
    expect(host.port.provider.running(chatId)).toBe(false);
  });

  it("reports a running operation as accepted without a second claim or worktree", async () => {
    const host = setup();
    const gate = deferred();
    host.port.hold.createWorkspace = gate.promise;
    const create = request("workspace.create", repo(), { baseBranch: "main" });
    const running = host.adapter.operate(me, create.input, create.params);
    while (!host.port.calls.includes("createWorkspace")) await flush();
    const during = footprint(host);
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: true, result: { state: "accepted" } });
    expect(footprint(host)).toEqual(during);
    gate.release();
    expect(await running).toMatchObject({ ok: true });
  });

  it("returns a settled outcome without running the work again", async () => {
    const host = setup();
    const create = request("workspace.create", repo(), { baseBranch: "main" });
    const created = await host.adapter.operate(me, create.input, create.params);
    if (!created.ok) throw new Error(created.reason);
    const workspaceId = (created.result as { workspaceId: string }).workspaceId;
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const started = await host.adapter.operate(me, prompt.input, prompt.params);
    if (!started.ok) throw new Error(started.reason);
    const settled = footprint(host);
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: true, result: { state: "succeeded", result: { workspaceId } } });
    expect(await host.adapter.status(me, prompt.input, prompt.params)).toEqual({ ok: true, result: { state: "succeeded", result: started.result } });
    expect(footprint(host)).toEqual(settled);
  });

  it("logs why a create failed on the host only, as its error code, never the error's text", async () => {
    const host = setup();
    host.port.createWorkspace = async () => {
      throw Object.assign(new Error("Could not read origin URL from /Users/me/web. Run `git remote add origin <url>` first."), { code: "NOT_A_REPO" });
    };
    const operationId = randomUUID();
    const create = request("workspace.create", repo(), { baseBranch: "main" }, me, operationId);
    const result = await host.adapter.operate(me, create.input, create.params);
    expect(result).toMatchObject({ ok: false, reason: "failed", error: { code: "host-operation-failed" } });
    expect(JSON.stringify(result)).not.toMatch(/origin|Users/);
    expect(host.diagnostics).toEqual([{ operationId, operation: "workspace.create", stage: "engine-create", category: "NOT_A_REPO", outcome: "failed" }]);
    expect(JSON.stringify(host.diagnostics)).not.toMatch(/origin|Users/);
    expect(host.events.map(entry => JSON.stringify(entry.event)).join("")).not.toMatch(/NOT_A_REPO/);

    // A code that isn't a plain constant is not passed through, and a log that throws changes nothing.
    expect(hostDiagnosticCategory(Object.assign(new Error("x"), { code: "/Users/me" }))).toBe("UNEXPECTED");
    // A well-formed code that isn't a known one carries data too: refused.
    expect(hostDiagnosticCategory(Object.assign(new Error("x"), { code: "MY_SECRET_REPO_NAME" }))).toBe("UNEXPECTED");
    expect(hostDiagnosticCategory(Object.assign(new Error("x"), { code: "SQLITE_CONSTRAINT_TRIGGER" }))).toBe("SQLITE_CONSTRAINT");
    expect(hostDiagnosticCategory(Object.assign(new Error("x"), { code: "ENOSPC" }))).toBe("ENOSPC");
    expect(hostDiagnosticCategory("text")).toBe("UNEXPECTED");
    const throwing = setup();
    (throwing.adapter as unknown as { deps: { diagnostic: () => void } }).deps.diagnostic = () => { throw new Error("log full"); };
    throwing.port.explode.add("createWorkspace");
    const again = request("workspace.create", repo(), { baseBranch: "main" });
    expect(await throwing.adapter.operate(me, again.input, again.params)).toMatchObject({ ok: false, reason: "failed" });
  });

  describe("a disk that is full", () => {
    const FULL_DISK = { ok: false, reason: "failed", error: { code: "no-space", message: expect.any(String) } };
    /** A real SQLITE_FULL for what `on` names. The returned function makes room again. */
    const fill = ({ db }: ReturnType<typeof setup>, on: string) => {
      db.exec(`CREATE TABLE IF NOT EXISTS ballast (bytes BLOB); CREATE TRIGGER need_space ${on} BEGIN INSERT INTO ballast VALUES(zeroblob(100000)); END;`);
      db.pragma("max_page_count = " + db.pragma("page_count", { simple: true }));
      return () => { db.pragma("max_page_count = 100000"); db.exec("DROP TRIGGER need_space"); };
    };

    it("is named to whoever asks for something, and nothing of it begins", async () => {
      const host = setup({ [ME]: grantFor(ME, { web: COMMAND }) }, undefined, undefined, undefined, undefined, true);
      const workspaceId = await createWorkspace(host), chatId = await createChat(host, workspaceId);
      const change = vi.fn(async () => ({ path: "file", digest: sha256("after") })), rename = vi.fn(async () => true);
      Object.assign(host.port, { changeCheckout: change, renameChat: rename });
      host.port.calls = [];
      const makeRoom = fill(host, "AFTER INSERT ON remote_receipts");
      const asked = [
        request("workspace.create", repo(), { baseBranch: "main" }), request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" }),
        request("checkout.write", ws(workspaceId), { path: "file", expectedDigest: sha256("before"), text: "after" }), request("chats.rename", ws(workspaceId), { chatId, title: "Other" }),
      ];
      for (const { input, params } of asked) {
        expect(await host.adapter.operate(me, input, params)).toEqual(FULL_DISK);
        expect(await host.adapter.status(me, input, params)).toMatchObject({ ok: true, result: { state: "unconfirmed" } });
      }
      expect([host.port.calls.filter(call => ["createWorkspace", "startTurn"].includes(call)), change.mock.calls, rename.mock.calls]).toEqual([[], [], []]);
      makeRoom();
      const [create, message] = asked;
      expect([await host.adapter.operate(me, create!.input, create!.params), await host.adapter.operate(me, message!.input, message!.params)]).toMatchObject([{ ok: true }, { ok: true }]);
    });

    it("doesn't hide what happened when only the end can't be written down, and the same id never runs twice", async () => {
      const host = setup();
      fill(host, "AFTER UPDATE ON remote_receipts");
      const made = request("workspace.create", repo(), { baseBranch: "main" });
      expect(await host.adapter.operate(me, made.input, made.params)).toMatchObject({ ok: true, result: { workspaceId: expect.any(String) } });
      host.port.explode.add("createWorkspace");
      const refused = request("workspace.create", repo(), { baseBranch: "main" });
      expect(await host.adapter.operate(me, refused.input, refused.params)).toMatchObject({ ok: false, reason: "failed", error: { code: "host-operation-failed" } });
      const asked = host.port.calls.filter(call => call === "createWorkspace").length;
      expect(await host.adapter.operate(me, made.input, made.params)).toMatchObject({ ok: false });
      expect(host.port.calls.filter(call => call === "createWorkspace")).toHaveLength(asked);
    });

    it("gives a message back whole when it can't be saved", async () => {
      const host = setup(undefined, undefined, undefined, undefined, undefined, true);
      const workspaceId = await createWorkspace(host), chatId = await createChat(host, workspaceId);
      host.port.calls = [];
      fill(host, "AFTER INSERT ON host_prompt_states");
      const { input, params } = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
      expect(await host.adapter.operate(me, input, params)).toEqual(FULL_DISK);
      expect(host.port.calls).not.toContain("startTurn");
      expect(await host.adapter.read(me, { principal: me, operation: "chats.queue", destination: ws(workspaceId), params: { chatId } })).toMatchObject({ ok: true, result: { waiting: [] } });
    });

    it("is named when a turn can't be written down, and for a change to its agents", async () => {
      const host = setup(), full = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
      const workspaceId = await createWorkspace(host), chatId = await createChat(host, workspaceId);
      host.port.calls = [];
      host.transcript.openTurn = () => { throw full; };
      const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
      expect(await host.adapter.operate(me, prompt.input, prompt.params)).toEqual(FULL_DISK);
      expect(host.port.calls).not.toContain("startTurn");
      host.grants[ME] = grantFor(ME, { web: COMMAND });
      Object.assign(host.port, { hostAgents: { change: async () => { throw full; } } });
      for (const [operation, params] of [["hostAgents.allow", { provider: "codex", allowed: false }], ["hostAgents.signInLink", { provider: "codex" }]] as const) {
        const { input } = request(operation, { kind: "host", hostId: HOST }, params);
        expect(await host.adapter.operate(me, input, params), operation).toEqual(FULL_DISK);
      }
    });

    it("is looked for where the database only says that it couldn't write, and never guessed", async () => {
      // As a quota that was used up before says it.
      let code = "SQLITE_IOERR_WRITE";
      const stuck = () => { throw Object.assign(new Error("disk I/O error"), { code }); };
      const host = setup({ [ME]: grantFor(ME, { web: COMMAND }) }), looked = vi.fn(() => true), workspaceId = await createWorkspace(host), chatId = await createChat(host, workspaceId);
      (host.adapter as unknown as { deps: { diskFull: () => boolean } }).deps.diskFull = looked;
      const ask = ({ input, params }: ReturnType<typeof request>) => host.adapter.operate(me, input, params);
      const prompt = () => ask(request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" })), create = () => ask(request("workspace.create", repo(), { baseBranch: "main" }));
      const begin = vi.spyOn(host.ledger, "claim"), end = vi.spyOn(host.ledger, "settle"), { openTurn } = host.transcript, { createWorkspace: made } = host.port;
      Object.assign(host.port, { hostAgents: { change: stuck }, listAgents: stuck, renameChat: stuck });
      const places: [string, () => Promise<unknown>][] = [
        ["an agent", () => { const params = { provider: "codex", allowed: false }; return ask(request("hostAgents.allow", { kind: "host", hostId: HOST }, params)); }],
        ["a read", () => host.adapter.read(me, { principal: me, operation: "agents.list", params: {} })],
        ["a name", () => ask(request("chats.rename", ws(workspaceId), { chatId, title: "Other" }))],
        ["a turn", () => { host.transcript.openTurn = stuck; return prompt().finally(() => { host.transcript.openTurn = openTurn; }); }],
        ["a workspace", () => { host.port.createWorkspace = async () => stuck(); return create().finally(() => { host.port.createWorkspace = made; }); }],
      ];
      for (const [place, happens] of places) {
        code = "SQLITE_IOERR_WRITE";
        looked.mockReturnValue(true);
        expect(await happens(), place).toEqual(FULL_DISK);
        // With room it is some other trouble, and no other error makes it look.
        looked.mockReturnValue(false);
        expect(await happens(), place).toMatchObject({ ok: false, reason: "failed", error: { code: "host-operation-failed" } });
        looked.mockClear().mockReturnValue(true);
        code = "SQLITE_BUSY";
        expect(await happens(), place).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
        expect(looked, place).not.toHaveBeenCalled();
      }
      code = "SQLITE_IOERR_WRITE";
      begin.mockImplementationOnce(stuck);
      expect(await create()).toEqual(FULL_DISK);
      end.mockImplementationOnce(stuck);
      expect(await create()).toMatchObject({ ok: true });
      looked.mockReturnValue(false);
      for (const written of [begin, end]) {
        written.mockImplementationOnce(stuck);
        await expect(create()).rejects.toMatchObject({ code });
      }
    });

    it("is told from Git's own words and through what wraps it", async () => {
      const full = (over: object) => Object.assign(new Error("git worktree failed"), over);
      for (const error of [
        full({ code: "ENOSPC" }), full({ code: "EDQUOT" }), full({ code: "HOST_ENGINE_PORT", cause: full({ code: "ENOSPC" }) }),
        full({ code: "GIT_COMMAND_FAILED", context: { stderr: "error: unable to write file README.md: No space left on device\nfatal: could not reset" } }),
        full({ code: "GIT_COMMAND_FAILED", context: { stderr: "fatal: cannot create directory at 'src': Disk quota exceeded" } }),
      ]) {
        const host = setup();
        host.port.createWorkspace = async () => { throw error; };
        const { input, params } = request("workspace.create", repo(), { baseBranch: "main" });
        expect(await host.adapter.operate(me, input, params)).toEqual(FULL_DISK);
        expect(host.ledger.get(input.operationId)).toMatchObject({ state: "failed", outcome: { error: { code: "no-space" } } });
      }
    });

    it("is why an agent couldn't be checked, for whoever asks for a new look", async () => {
      const host = setup(), looked = vi.fn(() => true);
      const row = (unavailable: string[], allowed = true) => ({ provider: "claude", installed: null, runtime: null, signIn: "unverified", allowed, unavailable });
      const rows = [row(["unverified"])];
      Object.assign(host.port, { listAgents: async () => ({ checkedAt: NOW, agents: rows }) });
      (host.adapter as unknown as { deps: { diskFull: () => boolean } }).deps.diskFull = looked;
      const read = (params: object) => host.adapter.read(me, { principal: me, operation: "agents.list", params });
      expect(await read({ refresh: true })).toEqual(FULL_DISK);
      // The list itself stays readable: it says which agents there are.
      expect(await read({})).toMatchObject({ ok: true });
      looked.mockReturnValue(false);
      expect(await read({ refresh: true })).toMatchObject({ ok: true });
      looked.mockClear();
      rows[0] = row(["signed-out"]);
      await read({ refresh: true });
      rows[0] = row(["unverified", "not-allowed"], false);
      await read({ refresh: true });
      expect(looked).not.toHaveBeenCalled();
    });
  });

  it("logs a create that fails before the engine is asked, at reserving its ids, once and without the error's text", async () => {
    const failed = { ok: false, reason: "failed", error: { code: "host-operation-failed", message: expect.any(String) } };
    const host = setup();
    host.port.allocateNativeWorkspaceId = () => {
      throw Object.assign(new Error("/Users/me/web: no room"), { code: "ENOSPC" });
    };
    const allocating = randomUUID();
    let create = request("workspace.create", repo(), {}, me, allocating);
    expect(await host.adapter.operate(me, create.input, create.params)).toEqual({ ...failed, error: { ...failed.error, code: "no-space" } });

    const reserving = randomUUID();
    host.port.allocateNativeWorkspaceId = FakePort.prototype.allocateNativeWorkspaceId.bind(host.port);
    const reserve = vi.spyOn(host.bindings, "reserve").mockImplementationOnce(() => {
      throw Object.assign(new Error("database is locked: /Users/me/host.db"), { code: "SQLITE_BUSY_SNAPSHOT" });
    });
    create = request("workspace.create", repo(), {}, me, reserving);
    expect(await host.adapter.operate(me, create.input, create.params)).toEqual(failed);
    reserve.mockRestore();

    expect(host.diagnostics).toEqual([
      { operationId: allocating, operation: "workspace.create", stage: "reserve", category: "ENOSPC", outcome: "failed" },
      { operationId: reserving, operation: "workspace.create", stage: "reserve", category: "SQLITE_BUSY", outcome: "failed" },
    ]);
    expect(JSON.stringify(host.diagnostics)).not.toMatch(/Users|locked|room/);
    expect(host.port.calls).not.toContain("createWorkspace");
    expect(host.bindings.unboundReservations(HOST, PROFILE)).toEqual([]);
    expect(host.ledger.get(reserving)).toMatchObject({ state: "failed" });
  });

  it("returns a failed outcome as its fixed error, with no host path", async () => {
    const host = setup();
    host.port.explode.add("createWorkspace");
    const create = request("workspace.create", repo(), { baseBranch: "main" });
    expect(await host.adapter.operate(me, create.input, create.params)).toMatchObject({ ok: false, reason: "failed" });
    const failed = footprint(host);
    const status = await host.adapter.status(me, create.input, create.params);
    expect(status).toMatchObject({ ok: true, result: { state: "failed", error: { code: expect.any(String) } } });
    expect(JSON.stringify(status)).not.toMatch(NATIVE_OR_PATH);
    expect(footprint(host)).toEqual(failed);
  });

  it("reports an operation an earlier host run left unfinished as unknown and never runs it", async () => {
    const host = setup();
    const gate = deferred();
    host.port.hold.createWorkspace = gate.promise;
    const create = request("workspace.create", repo(), { baseBranch: "main" });
    const running = host.adapter.operate(me, create.input, create.params).catch(error => error);
    while (!host.port.calls.includes("createWorkspace")) await flush();
    // What a restart does to receipts the previous run claimed and never settled.
    expect(recoverInterruptedReceipts(host.db, randomUUID(), NOW)).toBe(1);
    const recovered = footprint(host);
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: true, result: { state: "unknown" } });
    expect(footprint(host)).toEqual(recovered);
    gate.release();
    await running;
  });

  it("refuses status to another controller, to changed params and after access ends", async () => {
    const grants: Record<string, RemoteGrant | undefined> = { [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ALL }) };
    const host = setup(grants);
    const create = request("workspace.create", repo(), { baseBranch: "main" });
    expect(await host.adapter.operate(me, create.input, create.params)).toMatchObject({ ok: true });
    const settled = footprint(host);

    const theirs = { ...create.input, principal: other };
    const resigned = { ...theirs, payloadDigest: sha256(canonicalRemoteOperationInput({ ...theirs }, create.params)) };
    expect(await host.adapter.status(other, resigned, create.params)).toEqual({ ok: false, reason: "identity-changed" });
    expect(await host.adapter.status(me, create.input, { baseBranch: "dev" })).toEqual({ ok: false, reason: "payload-changed" });
    expect(await host.adapter.status(me, { ...create.input, operation: "fs.listDir" }, create.params)).toEqual({ ok: false, reason: "unknown-operation" });
    expect(await host.adapter.status(me, create.input, { repoRoot: "/Users/me/web" })).toEqual({ ok: false, reason: "invalid-params" });

    grants[ME] = grantFor(ME, { web: ["read"] });
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: false, reason: "capability-not-granted" });
    grants[ME] = undefined;
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: false, reason: "revoked" });
    grants[ME] = grantFor(ME, { web: ALL });
    host.port.retired.add("web");
    expect(await host.adapter.status(me, create.input, create.params)).toEqual({ ok: false, reason: "repository-unavailable" });
    expect(footprint(host)).toEqual(settled);
  });
});

describe("host adapter step 2.2b proof operations", () => {
  const EDITOR: RemoteGrant["repositories"][string] = ["read", "edit", "create-workspace", "run-agent"];

  async function allow(host: ReturnType<typeof setup>, turnId: string, workspaceId: string, principal = me) {
    const { requestId, resolverEpoch } = permissionOf(host, turnId);
    const answered = await host.adapter.answer(principal, {
      principal, answer: { destination: { hostId: HOST, workspaceId }, requestId, resolverEpoch, turnId, kind: "permission" },
      response: { decision: "allow" },
    });
    expect(answered).toEqual({ ok: true, result: { answered: true } });
    await flush();
  }
  const texts = (host: ReturnType<typeof setup>) => host.events.flatMap(entry => entry.event.kind === "text" ? [entry.event.text] : []);

  it("starts an agent only with Read beside Run agent, never implying Read", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ["create-workspace", "run-agent"] }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.port.calls = [];
    const { input, params } = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.operate(me, input, params)).toEqual({ ok: false, reason: "capability-not-granted" });
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.provider.invocations).toBe(0);
  });

  it("writes the one controlled edit only with Edit at turn start and at the write, once, on the turn's receipt", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const started = await host.adapter.operate(me, prompt.input, prompt.params);
    const turnId = (started as { result: { turnId: string } }).result.turnId;
    await allow(host, turnId, workspaceId);
    expect(host.port.writes).toEqual([{ providerRequestId: expect.any(String), outcome: "written" }]);
    expect(host.edits.get(prompt.input.operationId)).toEqual({ turnId, workspaceId, path: "README.md", state: "written" });
    expect(texts(host)).toContain("Edited README.md.");
    // A replay of the operation that started the turn starts nothing and writes nothing again.
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toMatchObject({ ok: true, replayed: true });
    expect(host.port.writes).toHaveLength(1);
  });

  const kinds = (host: ReturnType<typeof setup>) => host.events.map(entry => entry.event.kind);
  /** A turn without Edit: no prompt, nothing pending, no write, one refusal before done, and no denial text. */
  function expectRefusedWithoutPrompt(host: ReturnType<typeof setup>, turnId: string) {
    expect(host.events.some(entry => entry.event.kind === "permission")).toBe(false);
    expect(host.port.capabilityRefusals).toHaveLength(1);
    expect(host.port.calls).not.toContain("writeFixtureFile");
    expect(host.port.writes).toEqual([]);
    const refusals = host.events.filter(entry => entry.event.kind === "refused");
    expect(refusals).toEqual([{
      scope: expect.objectContaining({ kind: "transcript", turnOwnerId: ME }),
      event: { kind: "refused", workspaceId: expect.any(String), chatId: expect.any(String), turnId, capability: "edit", reason: "capability-not-granted" },
    }]);
    expect(kinds(host).indexOf("refused")).toBeLessThan(kinds(host).indexOf("done"));
    expect(kinds(host).filter(kind => kind === "done")).toHaveLength(1);
    expect(texts(host)).toEqual(["Looking at the workspace.", "Done."]);
    expect(texts(host).join("\n")).not.toMatch(/Permission denied|Skipped editing|did not allow editing/);
  }

  it("never offers the edit's permission to an owner without Edit: one refusal before done, nothing pending and no write", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(host);
    await flush();
    expectRefusedWithoutPrompt(host, turn.turnId);
    expect((await host.adapter.pendingRequests(me) as { result: { requests: unknown[] } }).result.requests).toEqual([]);
    const prepared = await host.adapter.prepareSnapshot(me);
    const snapshot = (prepared as { capture: () => { result: { requests: unknown[]; transcripts: Array<{ entries: unknown[] }> } } }).capture();
    expect(snapshot.result.requests).toEqual([]);
    expect(snapshot.result.transcripts[0].entries).toContainEqual(
      { seq: expect.any(Number), turnId: turn.turnId, kind: "refused", capability: "edit", reason: "capability-not-granted", recordedAt: NOW },
    );
    expect(host.edits.get(turn.prompt.input.operationId)).toBeUndefined();
    // The provider heard a refusal, never an answer.
    expect(host.port.provider.received).toEqual([]);
    expect(host.port.provider.running(turn.chatId)).toBe(false);
  });

  it("still offers the edit's permission to an owner with Edit, and an explicit deny stays agent text", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(host);
    const { requestId, resolverEpoch } = permissionOf(host, turn.turnId);
    expect(host.adapter.promptLive(requestId, resolverEpoch)).toBe(true);
    expect(host.port.capabilityRefusals).toEqual([]);
    expect(await host.adapter.answer(me, {
      principal: me, answer: { destination: { hostId: HOST, workspaceId: turn.workspaceId }, requestId, resolverEpoch, turnId: turn.turnId, kind: "permission" },
      response: { decision: "deny" },
    })).toEqual({ ok: true, result: { answered: true } });
    await flush();
    expect(texts(host)).toEqual(["Looking at the workspace.", "Permission denied.", "Skipped editing README.md.", "Done."]);
    expect(kinds(host)).not.toContain("refused");
    expect(host.port.writes).toEqual([]);
  });

  it("publishes nothing, a refusal included, for a start that fails", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.port.explode.add("startTurn");
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.operate(me, prompt.input, prompt.params)).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    await flush();
    expect(host.port.raisedDuringFailedStart).toBe(1);
    expect(host.events).toEqual([]);
    expect(host.port.capabilityRefusals).toEqual([]);
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_transcript").get()).toEqual({ n: 0 });
  });

  it("refuses the edit's permission when Edit was granted only after the turn started", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const started = deferred();
    host.port.hold.startTurn = started.promise;
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const operating = host.adapter.operate(me, prompt.input, prompt.params);
    await flush();
    // Edit granted while the start is in flight (a new grant at the same epoch, as a fake can show it) is not enough.
    host.grants[ME] = grantFor(ME, { web: EDITOR });
    started.release();
    const turnId = ((await operating) as { result: { turnId: string } }).result.turnId;
    await flush();
    expectRefusedWithoutPrompt(host, turnId);
  });

  it("refuses the edit's permission when Edit was removed between the turn's start and the prompt's release", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const started = deferred();
    host.port.hold.startTurn = started.promise;
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const operating = host.adapter.operate(me, prompt.input, prompt.params);
    await flush();
    host.grants[ME] = grantFor(ME, { web: ALL });
    started.release();
    const turnId = ((await operating) as { result: { turnId: string } }).result.turnId;
    await flush();
    expectRefusedWithoutPrompt(host, turnId);
  });

  /** Starts an edit turn without Edit, running `meanwhile` while the provider's first prompt is still held. */
  async function heldEditTurn(host: ReturnType<typeof setup>, meanwhile: () => void) {
    const started = deferred();
    host.port.hold.startTurn = started.promise;
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const operating = host.adapter.operate(me, prompt.input, prompt.params);
    await flush();
    meanwhile();
    started.release();
    const operated = await operating;
    await flush();
    // The operation's own last check may refuse it after the turn started; the turn's events name it either way.
    const turnId = host.events[0]!.event.turnId;
    if (!turnId) throw new Error("No edit turn");
    return { workspaceId, chatId, turnId, operated, prompt };
  }
  /**
   * Authority that can't be established is not a refusal, and never a prompt:
   * the turn ends as one whose prompt expired does, with nothing pending,
   * answered or written.
   */
  async function expectEndedUnoffered(host: ReturnType<typeof setup>, { turnId, chatId, workspaceId }: { turnId: string; chatId: string; workspaceId: string }) {
    expect(kinds(host)).not.toContain("permission");
    expect(kinds(host)).not.toContain("refused");
    expect(host.port.capabilityRefusals).toEqual([]);
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_transcript WHERE kind = 'refused'").get()).toEqual({ n: 0 });
    expect(host.events.filter(entry => entry.event.kind === "done").map(entry => entry.event)).toEqual([
      { kind: "done", workspaceId, chatId, turnId, stopReason: "cancelled" },
    ]);
    expect(host.port.provider.running(chatId)).toBe(false);
    expect(host.port.provider.received).toEqual([]);
    expect(host.port.calls).not.toContain("answer");
    expect(host.port.calls).not.toContain("writeFixtureFile");
    expect(host.port.writes).toEqual([]);
    const pending = await host.adapter.pendingRequests(me);
    if (pending.ok) expect((pending.result as { requests: unknown[] }).requests).toEqual([]);
  }

  it("ends the turn, without a prompt or a refusal, when the grant expires during the prompt's repository verification", async () => {
    const expiresAt = NOW + 60_000;
    const host = setup({ [ME]: grantFor(ME, { web: ALL }, { expiresAt }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await heldEditTurn(host, () => {
      // Verifying the repository (Git, in the real port) takes long enough for the grant to lapse.
      host.port.onApproval = () => {
        clock.now = expiresAt;
      };
    });
    expect(clock.now).toBe(expiresAt);
    expect(turn.operated).toEqual({ ok: false, reason: "expired" });
    await expectEndedUnoffered(host, turn);
  });

  it("ends the turn, without a prompt or a refusal, for a revoked grant or a retired repository at the prompt", async () => {
    const revoked = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const first = await heldEditTurn(revoked, () => {
      revoked.grants[ME] = grantFor(ME, { web: ALL }, { revokedAt: NOW - 1 });
    });
    expect(first.operated).toEqual({ ok: false, reason: "revoked" });
    await expectEndedUnoffered(revoked, first);

    const retired = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const second = await heldEditTurn(retired, () => {
      retired.port.retired.add("web");
    });
    await expectEndedUnoffered(retired, second);
  });

  it("never offers the edit's permission after a repository verification that failed once and then succeeds", async () => {
    for (const capabilities of [ALL, EDITOR]) {
      clock.now = NOW;
      const host = setup({ [ME]: grantFor(ME, { web: capabilities }) }, undefined, EDIT_FIXTURE_SCRIPT);
      let failures = 1;
      const turn = await heldEditTurn(host, () => {
        // The prompt's own verification fails; every one after it succeeds.
        host.port.onApproval = () => {
          if (failures-- > 0) host.port.retired.add("web");
          else host.port.retired.delete("web");
        };
      });
      expect(failures).toBeLessThan(0);
      expect(turn.operated).toMatchObject({ ok: true, result: { turnId: turn.turnId } });
      await expectEndedUnoffered(host, turn);
      // Verification succeeds now, and still nothing is offered or answerable.
      expect(host.port.repositoryApproved("web")).toBe(true);
      expect(await host.adapter.pendingRequests(me)).toEqual({ ok: true, result: { requests: [] } });
      const prepared = await host.adapter.prepareSnapshot(me);
      const snapshot = (prepared as { capture: () => { result: { requests: unknown[]; transcripts: Array<{ entries: Array<{ kind: string }> }> } } }).capture();
      expect(snapshot.result.requests).toEqual([]);
      expect(snapshot.result.transcripts.flatMap(window => window.entries.map(entry => entry.kind))).not.toContain("refused");
      expect(host.edits.get(turn.prompt.input.operationId)).toBeUndefined();
    }
  });

  it("refuses at the write an edit after a permission that declares no capability, without Edit or with Edit added late", async () => {
    // Defence in depth: the write checks Edit itself, whatever the permission before it declared.
    const UNDECLARED: readonly FixtureStep[] = EDIT_FIXTURE_SCRIPT.map(step => step.kind === "permission" ? { kind: "permission", title: step.title } : step);
    const without = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, UNDECLARED);
    let turn = await editTurn(without);
    await allow(without, turn.turnId, turn.workspaceId);
    expect(without.port.writes).toEqual([{ providerRequestId: expect.any(String), outcome: "refused" }]);
    expect(without.edits.get(turn.prompt.input.operationId)).toBeUndefined();
    expect(texts(without)).toContain("The host did not allow editing README.md.");

    const later = setup({ [ME]: grantFor(ME, { web: ALL }) }, undefined, UNDECLARED);
    turn = await editTurn(later);
    later.grants[ME] = grantFor(ME, { web: EDITOR });
    await allow(later, turn.turnId, turn.workspaceId);
    expect(later.port.writes.map(write => write.outcome)).toEqual(["refused"]);
  });

  it("refuses the edit when Edit is removed between the port's own checks and the write", async () => {
    const removed = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(removed);
    removed.port.beforeAuthorize = () => {
      removed.grants[ME] = grantFor(ME, { web: ALL });
    };
    await allow(removed, turn.turnId, turn.workspaceId);
    expect(removed.port.writes.map(write => write.outcome)).toEqual(["refused"]);
    // The claim was taken under Edit and settles as refused: nothing ever retries it.
    expect(removed.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "refused" });
  });

  async function editTurn(host: ReturnType<typeof setup>) {
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    return { workspaceId, chatId, prompt, turnId };
  }

  it("makes the edit's last check without repository verification, so a grant that expires during that verification writes nothing", async () => {
    const expiresAt = NOW + 60_000;
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }, { expiresAt }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(host);
    // Verifying the repository (Git, in the real port) takes long enough for the grant to lapse.
    host.port.beforeAuthorize = () => {
      host.port.onApproval = () => {
        clock.now = expiresAt;
      };
    };
    await allow(host, turn.turnId, turn.workspaceId);
    expect(host.port.approvals).toBeGreaterThan(0);
    expect(host.port.approvalsInAuthorize).toBe(0);
    expect(host.port.writes.map(write => write.outcome)).toEqual(["refused"]);
    expect(host.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "refused" });

    // With the grant current throughout, the same edit is written, and its final check still verifies no repository.
    const current = setup({ [ME]: grantFor(ME, { web: EDITOR }, { expiresAt }) }, undefined, EDIT_FIXTURE_SCRIPT);
    clock.now = NOW;
    const again = await editTurn(current);
    await allow(current, again.turnId, again.workspaceId);
    expect(current.port.writes.map(write => write.outcome)).toEqual(["written"]);
    expect(current.port.approvalsInAuthorize).toBe(0);
  });

  it("checks Run agent and Read again after recording the turn, and starts no provider when the grant lapsed meanwhile", async () => {
    const expiresAt = NOW + 60_000;
    const host = setup({ [ME]: grantFor(ME, { web: ALL }, { expiresAt }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const openTurn = host.transcript.openTurn.bind(host.transcript);
    const opened: string[] = [];
    host.transcript.openTurn = input => {
      opened.push(input.turnId);
      openTurn(input);
      // The durable write is slow enough for the grant to expire.
      clock.now = expiresAt;
    };
    host.port.calls = [];
    const { input, params } = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.operate(me, input, params)).toEqual({ ok: false, reason: "expired" });
    expect(opened).toHaveLength(1);
    expect(host.port.calls).not.toContain("startTurn");
    expect(host.port.provider.invocations).toBe(0);
    // Nothing ran, so the recorded turn is closed whole: no gap after a restart.
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_transcript_turns").get()).toEqual({ n: 0 });
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_transcript").get()).toEqual({ n: 0 });

    // Read removed by the same write: refused too.
    clock.now = NOW;
    const reading = setup({ [ME]: grantFor(ME, { web: ALL }) });
    const ws2 = await createWorkspace(reading);
    const chat2 = await createChat(reading, ws2);
    const open2 = reading.transcript.openTurn.bind(reading.transcript);
    reading.transcript.openTurn = turnInput => {
      open2(turnInput);
      reading.grants[ME] = grantFor(ME, { web: ["create-workspace", "run-agent"] });
    };
    const second = request("AGENT_PROMPT", ws(ws2), { chatId: chat2, prompt: "go" });
    expect(await reading.adapter.operate(me, second.input, second.params)).toEqual({ ok: false, reason: "capability-not-granted" });
    expect(reading.port.provider.invocations).toBe(0);
  });

  it("checks Run agent and Read last inside the port's start, after its ownership lookup, and starts nothing when the grant lapsed there", async () => {
    const expiresAt = NOW + 60_000;
    const host = setup({ [ME]: grantFor(ME, { web: ALL }, { expiresAt }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.port.beforeStart = () => { clock.now = expiresAt; };
    const { input, params } = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    expect(await host.adapter.operate(me, input, params)).toEqual({ ok: false, reason: "expired" });
    expect(host.port.provider.invocations).toBe(0);
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_transcript_turns").get()).toEqual({ n: 0 });
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_transcript").get()).toEqual({ n: 0 });
  });

  it("reads the first prompt and activity only for current chats in this generation", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ["read"] }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const foreign = await createChat(host, await createWorkspace(host));
    const read = (operation: string, params = {}) => host.adapter.read(other, {
      principal: other, operation, destination: ws(workspaceId), params,
    });
    const prompt = { workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user" as const, text: "First" };
    host.transcript.append(prompt);
    host.transcript.append({ ...prompt, kind: "update", update: { sessionUpdate: "agent_thought_chunk", text: "private" } });
    const seeds = () => read("chats.titleSeeds", { chatIds: [chatId] });
    const seed = { chatId, seq: 1, prompt: "First", answered: false };
    expect(await seeds()).toEqual({ ok: true, result: { workspaceId, bindingGeneration: 1, seeds: [seed] } });
    host.transcript.append({ ...prompt, kind: "done", stopReason: "cancelled" });
    host.transcript.append({ ...prompt, turnId: randomUUID(), text: "Second" });
    host.transcript.append({ ...prompt, bindingGeneration: 2, text: "hidden" });
    expect(await seeds()).toMatchObject({ result: { seeds: [{ ...seed, answered: true }] } });
    expect(await read("chats.summariesForFolder")).toEqual({ ok: true, result: {
      workspaceId, bindingGeneration: 1, summaries: [
        { chatId, title: "Hello", agentId: "fixture", summary: "First", userMessageCount: 2, lastMessageAt: NOW },
      ],
    } });
    expect(await read("chats.summariesForFolder", { excludeChatId: chatId })).toMatchObject({ result: { summaries: [] } });
    expect(await read("chats.titleSeeds", { chatIds: [chatId, foreign] })).toEqual({ ok: false, reason: "invalid-request" });
    expect(await read("chats.summariesForFolder", { folder: "/tmp" })).toEqual({ ok: false, reason: "invalid-params" });
    expect(await read("chats.titleSeeds", { chatIds: Array.from({ length: 51 }, () => randomUUID()) }))
      .toEqual({ ok: false, reason: "invalid-params" });
    host.grants[OTHER] = grantFor(OTHER, { web: ["create-workspace"] });
    expect(await seeds()).toEqual({ ok: false, reason: "capability-not-granted" });
    host.grants[OTHER] = grantFor(OTHER, { web: ["read"] });
    host.transcript.append(prompt, { missingBefore: 1 });
    expect(await read("chats.summariesForFolder")).toEqual({ ok: false, reason: "not-available" });
    host.port.chats.delete(chatId);
    expect(await seeds()).toEqual({ ok: false, reason: "invalid-request" });
  });

  it("refuses oversized history without dropping a chat or truncating its prompt", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }) });
    const workspaceId = await createWorkspace(host);
    const chatIds = [];
    for (let index = 0; index < 3; index++) {
      const chatId = await createChat(host, workspaceId);
      chatIds.push(chatId);
      host.transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user", text: "x".repeat(100_000) });
    }
    for (const operation of ["chats.titleSeeds", "chats.summariesForFolder"]) {
      const params = operation === "chats.titleSeeds" ? { chatIds } : {};
      expect(await host.adapter.read(me, { principal: me, operation, destination: ws(workspaceId), params }))
        .toEqual({ ok: false, reason: "not-available" });
    }
  });

  it("searches only current chats in this binding, including streamed replies but no private updates", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ["read"] }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turn = { workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID() };
    const search = (query: string, extra = {}) => host.adapter.read(other, {
      principal: other, operation: "messages.search", destination: ws(workspaceId), params: { query, ...extra },
    });
    const prompt = { ...turn, kind: "user" as const, text: "Find the needle" };
    host.transcript.append(prompt);
    host.transcript.append({ ...turn, kind: "update", update: { sessionUpdate: "agent_message_chunk", text: "a need" } });
    host.transcript.append({ ...turn, kind: "update", update: { sessionUpdate: "agent_message_chunk", text: "le here" } });
    host.transcript.append({ ...turn, kind: "update", update: { sessionUpdate: "agent_thought_chunk", text: "hidden needle" } });
    host.transcript.append({ ...turn, kind: "update", update: { sessionUpdate: "agent_message_chunk", parentToolId: "child", text: "hidden needle" } });
    host.transcript.append({ ...prompt, workspaceId: await createWorkspace(host), text: "hidden needle" });
    host.transcript.append({ ...prompt, bindingGeneration: 2, text: "hidden needle" });
    const deleted = await createChat(host, workspaceId);
    host.transcript.append({ ...prompt, chatId: deleted, text: "hidden needle" });
    host.port.chats.delete(deleted);
    expect(await search("NEEDLE")).toEqual({ ok: true, result: {
      workspaceId, bindingGeneration: 1, incomplete: false, truncated: false,
      hits: [
        { chatId, seq: 1, recordedAt: NOW, text: prompt.text },
        { chatId, seq: 2, recordedAt: NOW, text: "a needle here" },
      ],
    } });
    expect(await search("hidden")).toMatchObject({ ok: true, result: { hits: [] } });
    expect(await search("needle OR hidden")).toMatchObject({ ok: true, result: { hits: [] } });
    expect(await search("needle", { limit: 1 })).toMatchObject({ ok: true, result: { hits: [{ seq: 1 }], truncated: true } });
    for (const bad of ["", " ", "a\0b", "q".repeat(4097), "x ".repeat(65)])
      expect(await search(bad)).toEqual({ ok: false, reason: "invalid-params" });
    for (const extra of [{ limit: 0 }, { limit: 1.5 }, { limit: 501 }, { folder: "/other" }])
      expect(await search("needle", extra)).toEqual({ ok: false, reason: "invalid-params" });
    host.port.chats.delete(chatId);
    expect(await search("needle")).toMatchObject({ ok: true, result: { hits: [] } });
  });

  it("joins one provider message across interleaved events without merging different messages, gaps or turns", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turn = { workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID() };
    const read = (query: string) => host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query },
    });
    const chunk = (messageId: string, text: string, missingBefore = 0) => host.transcript.append({ ...turn, kind: "update",
      update: { sessionUpdate: "agent_message_chunk", messageId, text } }, { missingBefore });
    chunk("first", "retr");
    host.transcript.append({ ...turn, kind: "update", update: { sessionUpdate: "tool_call", title: "private", toolCallId: "t" } });
    chunk("second", "other");
    chunk("first", "ansmit");
    chunk("first", "ted", 1);
    turn.turnId = randomUUID();
    chunk("first", "ious");
    expect(await read("retransmit")).toMatchObject({ ok: true, result: { incomplete: true, hits: [{ seq: 1, text: "retransmit" }] } });
    for (const term of ["private", "retrother", "retransmitted", "tedious"])
      expect(await read(term)).toMatchObject({ ok: true, result: { hits: [] } });
  });

  it("keeps stream boundaries across search batches and fails closed when the first result cannot fit", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turn = { workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID() };
    const read = (query: string) => host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query },
    });
    const chunk = (messageId: string, text: string) => host.transcript.append({ ...turn, kind: "update",
      update: { sessionUpdate: "agent_message_chunk", messageId, text } });
    for (let i = 0; i < 31; i++) chunk("first", "word ");
    chunk("first", "inter");
    chunk("first", "rupted");
    chunk("second", "answer");
    expect(await read("interrupted")).toMatchObject({ ok: true, result: { hits: [{ seq: 1, text: "word ".repeat(31) + "interrupted" }] } });
    expect(await read("interruptedanswer")).toMatchObject({ ok: true, result: { hits: [] } });
    for (let i = 0; i < 10; i++) chunk("third", "big " + "z".repeat(30_000) + " ");
    expect(await read("big")).toEqual({ ok: false, reason: "not-available" });
    expect(await read("answer")).toMatchObject({ ok: true, result: { hits: [{ seq: 34, text: "answer" }] } });
  });

  it("does not deliver search results when the workspace gets rebound during the read", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user", text: "draft" });
    const search = host.transcript.search.bind(host.transcript);
    host.transcript.search = input => {
      const result = search(input);
      host.bindings.remap(workspaceId, 1, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
      return result;
    };
    expect(await host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query: "draft" },
    })).toEqual({ ok: false, reason: "binding-changed" });
  });

  it("refuses an oversized search before returning a partial set of chats", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user", text: "included" });
    expect(host.transcript.search({
      workspaceId, bindingGeneration: 1, query: "included",
      chatIds: new Set([chatId, ...Array.from({ length: 50_000 }, (_, i) => uuid(i + 10))]),
    })).toBeNull();
  });

  it("reports missing history and bounds the serialized search reply", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const search = () => host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query: "large" },
    });
    for (let i = 0; i < 4; i++) {
      host.transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user",
        text: "large " + "界".repeat(30_000) }, { missingBefore: 1 });
    }
    const answer = await search();
    expect(answer).toMatchObject({ ok: true, result: { incomplete: true, truncated: true, hits: [{ seq: 2 }, { seq: 4 }] } });
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(256 * 1024);
  });

  it("drops a search when the binding retires during the final repository check", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const binding = host.bindings.get(workspaceId)!;
    host.transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user", text: "private" });
    let approvals = 0;
    host.port.onApproval = () => {
      if (++approvals === 2) host.bindings.retire(binding);
    };
    const result = await host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query: "private" },
    });
    expect(host.bindings.get(workspaceId)).toBeUndefined();
    expect(result).toEqual({ ok: false, reason: "unknown-workspace" });
  });

  it("preserves a missing entry that becomes a durable gap while rechecking the chat list", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const append = host.transcript.append;
    host.transcript.append = () => { throw new Error("SQLITE_FULL"); };
    const turnId = await startTurn(host, workspaceId, chatId);
    host.transcript.append = append;
    const list = host.port.listChats.bind(host.port);
    let calls = 0;
    host.port.listChats = async native => {
      if (++calls === 2) await allow(host, turnId, workspaceId);
      return list(native);
    };
    const search = () => host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query: "missing" },
    });
    expect(await search()).toMatchObject({ ok: true, result: { incomplete: true } });
    expect(await search()).toMatchObject({ ok: true, result: { incomplete: true } });
  });

  it("drops search results after expiry or a chat moving before delivery", async () => {
    const expiresAt = NOW + 30_000;
    const host = setup({ [ME]: grantFor(ME, { web: ALL }, { expiresAt }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.transcript.append({ workspaceId, bindingGeneration: 1, chatId, turnId: randomUUID(), kind: "user", text: "confidential" });
    const read = () => host.adapter.read(me, {
      principal: me, operation: "messages.search", destination: ws(workspaceId), params: { query: "confidential" },
    });
    const search = host.transcript.search.bind(host.transcript);
    host.transcript.search = input => {
      const result = search(input);
      clock.now = expiresAt;
      return result;
    };
    expect(await read()).toEqual({ ok: false, reason: "expired" });
    clock.now = NOW;
    host.transcript.search = input => {
      const result = search(input);
      host.port.chats.delete(chatId);
      return result;
    };
    expect(await read()).toEqual({ ok: false, reason: "invalid-request" });
  });

  it("checks Read again after reading the transcript window and delivers nothing when the grant lapsed during the read", async () => {
    const expiresAt = NOW + 60_000;
    const host = setup({ [ME]: grantFor(ME, { web: ALL }, { expiresAt }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    await allow(host, turnId, workspaceId);
    const read = () => host.adapter.read(me, { principal: me, operation: "messages.window", destination: ws(workspaceId), params: { chatId } });
    expect(await read()).toMatchObject({ ok: true });
    const window = host.transcript.window.bind(host.transcript);
    let reads = 0;
    host.transcript.window = input => {
      reads += 1;
      clock.now = expiresAt;
      return window(input);
    };
    expect(await read()).toEqual({ ok: false, reason: "expired" });
    expect(reads).toBe(1);
  });

  it("records an edit whose write started and failed as uncertain, before the provider reports it, and never retries it", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    host.port.writeOutcome = "uncertain";
    const turn = await editTurn(host);
    const seen: string[] = [];
    const settle = host.edits.settle.bind(host.edits);
    host.edits.settle = (operationId, state) => {
      seen.push(`settled ${state}`, ...texts(host).filter(text => text.includes("README")));
      settle(operationId, state);
    };
    await allow(host, turn.turnId, turn.workspaceId);
    expect(seen).toEqual(["settled uncertain"]);
    expect(host.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "uncertain" });
    expect(texts(host)).toContain("The host could not confirm whether README.md was edited.");
    expect(await host.adapter.operate(me, turn.prompt.input, turn.prompt.params)).toMatchObject({ ok: true, replayed: true });
    expect(host.port.writes).toHaveLength(1);
  });

  it("drains a decided edit before stopping, and declines an edit requested once stopping began", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    let open!: () => void;
    host.port.hold.writeFixtureFile = new Promise<void>(resolve => (open = resolve));
    const turn = await editTurn(host);
    await allow(host, turn.turnId, turn.workspaceId);
    expect(host.adapter.outstandingEdits).toBe(1);
    let drained = false;
    const draining = host.adapter.drainEdits().then(() => { drained = true; });
    await flush();
    expect(drained).toBe(false);
    expect(host.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "claimed" });
    open();
    await draining;
    expect(host.adapter.outstandingEdits).toBe(0);
    expect(host.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "written" });

    // A turn that asks for its edit after stopping began never reaches a checkout.
    delete host.port.hold.writeFixtureFile;
    const late = await editTurn(host);
    await allow(host, late.turnId, late.workspaceId);
    expect(host.port.declined).toHaveLength(1);
    expect(host.port.writes).toHaveLength(1);
    expect(host.edits.get(late.prompt.input.operationId)).toBeUndefined();
    expect(texts(host)).toContain("The host did not allow editing README.md.");
  });

  it("reports transcript entries it could not record, and writes them down as a gap with the next entry it records", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const append = host.transcript.append.bind(host.transcript);
    host.transcript.append = () => { throw new Error("SQLITE_FULL"); };
    const prompt = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt: "go" });
    const turnId = ((await host.adapter.operate(me, prompt.input, prompt.params)) as { result: { turnId: string } }).result.turnId;
    // The live events still went out.
    expect(texts(host).length).toBeGreaterThan(0);
    const read = () => host.adapter.read(me, { principal: me, operation: "messages.window", destination: ws(workspaceId), params: { chatId } });
    const missing = 1 + texts(host).length;
    expect(await read()).toEqual({ ok: true, result: { chatId, entries: [], hasOlder: false, unrecorded: missing } });

    host.transcript.append = append;
    await allow(host, turnId, workspaceId);
    const after = await read() as { result: { entries: Array<{ kind: string; missing?: number }>; unrecorded?: number } };
    expect(after.result.unrecorded).toBeUndefined();
    expect(after.result.entries[0]).toMatchObject({ kind: "gap", missing });
    expect(after.result.entries.slice(1).every(entry => entry.kind !== "gap")).toBe(true);
    // The record survives a restart.
    const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink });
    expect(await restarted.adapter.read(me, { principal: me, operation: "messages.window", destination: ws(workspaceId), params: { chatId } }))
      .toEqual(after);
  });

  it("admits a prompt by its UTF-8 size, so every accepted prompt is recorded whole in any script", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const cases: Array<[string, string, boolean]> = [
      ["ASCII at the limit", "a".repeat(100_000), true],
      ["ASCII one byte over", "a".repeat(100_001), false],
      ["CJK just under", "中".repeat(33_333), true],
      ["CJK just over", "中".repeat(33_334), false],
      ["CJK at the limit", "中".repeat(33_333) + "a", true],
      ["emoji at the limit", "😀".repeat(25_000), true],
      ["emoji one byte over", "😀".repeat(25_000) + "a", false],
      ["40,000 CJK characters", "中".repeat(40_000), false],
    ];
    for (const [name, prompt, accepted] of cases) {
      const chatId = await createChat(host, workspaceId);
      const invocations = host.port.provider.invocations;
      const built = request("AGENT_PROMPT", ws(workspaceId), { chatId, prompt });
      const result = await host.adapter.operate(me, built.input, built.params);
      if (!accepted) {
        expect(result, name).toEqual({ ok: false, reason: "invalid-params" });
        expect(host.port.provider.invocations, name).toBe(invocations);
        continue;
      }
      expect(result, name).toMatchObject({ ok: true });
      const window = await host.adapter.read(me, { principal: me, operation: "messages.window", destination: ws(workspaceId), params: { chatId } }) as
        { result: { entries: Array<{ kind: string; text?: string }>; unrecorded?: number } };
      expect(window.result.unrecorded, name).toBeUndefined();
      expect(window.result.entries[0], name).toMatchObject({ kind: "user", text: prompt });
    }
    // host.db enforces the same byte limit.
    const insert = (seq: number, body: string) => host.db.prepare(`INSERT INTO host_transcript
      (workspace_id, binding_generation, chat_id, seq, turn_id, kind, body, recorded_at) VALUES ('w', 1, 'c', ?, 't', 'text', ?, 1)`).run(seq, body);
    expect(() => insert(1, "中".repeat(33_333) + "a")).not.toThrow();
    expect(() => insert(2, "😀".repeat(25_000) + "a")).toThrow(/CHECK/);
  });

  it("shows a turn as incomplete after a restart that followed a failed final transcript insert", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(host);
    const append = host.transcript.append.bind(host.transcript);
    host.transcript.append = (input, options) => {
      if (input.kind === "done") throw new Error("SQLITE_IOERR");
      return append(input, options);
    };
    await allow(host, turn.turnId, turn.workspaceId);
    expect(host.events.some(entry => entry.event.kind === "done")).toBe(true);
    const read = (adapter: HostAdapter) =>
      adapter.read(me, { principal: me, operation: "messages.window", destination: ws(turn.workspaceId), params: { chatId: turn.chatId } });
    const before = await read(host.adapter) as { result: { entries: Array<{ seq: number; kind: string }>; unrecorded?: number } };
    expect(before.result.unrecorded).toBe(1);
    expect(before.result.entries.at(-1)).toMatchObject({ kind: "text", text: "Done." });
    // The host stops before any later entry records the loss. The next start does.
    const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink });
    const after = await read(restarted.adapter) as { result: { entries: Array<{ seq: number; kind: string }>; unrecorded?: number } };
    expect(after.result.unrecorded).toBeUndefined();
    expect(after.result.entries.slice(0, -1)).toEqual(before.result.entries);
    expect(after.result.entries.at(-1)).toEqual({ seq: before.result.entries.length + 1, turnId: turn.turnId, kind: "gap", missing: 1, recordedAt: NOW });
    // Recorded once: a second restart adds nothing.
    const again = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink });
    expect(await read(again.adapter)).toEqual(after);
  });

  it("closes a turn's open record once a later entry writes its loss down, and starts no turn it cannot record", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(host);
    const append = host.transcript.append.bind(host.transcript);
    host.transcript.append = (input, options) => {
      if (input.kind === "done") throw new Error("SQLITE_IOERR");
      return append(input, options);
    };
    await allow(host, turn.turnId, turn.workspaceId);
    host.transcript.append = append;
    const next = request("AGENT_PROMPT", ws(turn.workspaceId), { chatId: turn.chatId, prompt: "again" });
    const second = ((await host.adapter.operate(me, next.input, next.params)) as { result: { turnId: string } }).result.turnId;
    await allow(host, second, turn.workspaceId);
    const read = (adapter: HostAdapter) =>
      adapter.read(me, { principal: me, operation: "messages.window", destination: ws(turn.workspaceId), params: { chatId: turn.chatId } });
    const before = await read(host.adapter) as { result: { entries: Array<{ kind: string; turnId: string }> } };
    expect(before.result.entries.filter(entry => entry.kind === "gap")).toEqual([expect.objectContaining({ missing: 1, turnId: second })]);
    // Both turns are accounted for: a restart writes no second gap.
    const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink });
    expect(await read(restarted.adapter)).toEqual(before);

    // A turn whose open record can't be written never starts.
    restarted.transcript.openTurn = () => { throw new Error("SQLITE_FULL"); };
    const invocations = host.port.provider.invocations;
    const refused = request("AGENT_PROMPT", ws(turn.workspaceId), { chatId: turn.chatId, prompt: "third" });
    expect(await restarted.adapter.operate(me, refused.input, refused.params)).toMatchObject({ ok: false });
    expect(host.port.provider.invocations).toBe(invocations);
  });

  it("settles an edit interrupted between its write and its record as uncertain at the next start, without writing again", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: EDITOR }) }, undefined, EDIT_FIXTURE_SCRIPT);
    const turn = await editTurn(host);
    // The file is written, then the host stops before the outcome is recorded.
    host.edits.settle = () => { throw new Error("host stopped"); };
    await allow(host, turn.turnId, turn.workspaceId);
    expect(host.port.writes).toEqual([expect.objectContaining({ outcome: "written" })]);
    expect(host.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "claimed" });
    const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink });
    expect(restarted.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "uncertain" });
    expect(() => restarted.edits.settle(turn.prompt.input.operationId, "written")).not.toThrow();
    expect(restarted.edits.get(turn.prompt.input.operationId)).toMatchObject({ state: "uncertain" });
    // The operation is never run again, so the file is never written again.
    expect(await restarted.adapter.operate(me, turn.prompt.input, turn.prompt.params)).toMatchObject({ ok: true, replayed: true });
    expect(host.port.writes).toHaveLength(1);
    expect(restarted.edits.claim({ operationId: turn.prompt.input.operationId, turnId: "t", workspaceId: turn.workspaceId, path: "README.md" })).toBe(false);
  });

  it("leaves out of a snapshot a prompt that expired while its transcripts were read", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const turnId = await startTurn(host, workspaceId, chatId);
    const prompt = permissionOf(host, turnId);
    const pending = await host.adapter.pendingRequests(me) as { result: { requests: Array<{ requestId: string; expiresAt: number }> } };
    expect(pending.result.requests.map(request => request.requestId)).toEqual([prompt.requestId]);
    const expiresAt = pending.result.requests[0]!.expiresAt;
    const window = host.transcript.window.bind(host.transcript);
    let reads = 0;
    host.transcript.window = input => {
      reads += 1;
      // The prompt's deadline passes while the snapshot reads the transcript.
      clock.now = expiresAt;
      return window(input);
    };
    const prepared = await host.adapter.prepareSnapshot(me);
    if (!prepared.ok) throw new Error(prepared.reason);
    const captured = prepared.capture() as { ok: true; result: { requests: unknown[]; transcripts: Array<{ chatId: string }> } };
    expect(reads).toBeGreaterThan(0);
    expect(captured.ok).toBe(true);
    expect(captured.result.requests).toEqual([]);
    expect(captured.result.transcripts.map(entry => entry.chatId)).toEqual([chatId]);
    expect(await host.adapter.pendingRequests(me)).toEqual({ ok: true, result: { requests: [] } });
  });

  it("prepares a snapshot again when chat membership moved between its collection and its capture", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const prepared = await host.adapter.prepareSnapshot(me);
    if (!prepared.ok) throw new Error(prepared.reason);
    const chatId = await createChat(host, workspaceId);
    expect(prepared.capture()).toBeNull();
    const again = await host.adapter.prepareSnapshot(me);
    if (!again.ok) throw new Error(again.reason);
    const captured = again.capture() as { ok: true; result: { workspaces: Array<{ chats: Array<{ chatId: string }> }> } };
    expect(captured.result.workspaces[0]!.chats.map(chat => chat.chatId)).toEqual([chatId]);
  });

  it("reads a bounded diff and the host-owned transcript only with Read, without native paths, across a restart", async () => {
    const host = setup({ [ME]: grantFor(ME, { web: ALL, api: ALL }), [OTHER]: grantFor(OTHER, { api: ["read"] }) });
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    host.port.diffView = { files: [{ path: "README.md", additions: 1, deletions: 1 }], patch: "diff --git a/README.md b/README.md\n", truncated: false };
    const diffRead = (principal: RemotePrincipal) => host.adapter.read(principal, { principal, operation: "git.diff", destination: ws(workspaceId), params: {} });
    expect(await diffRead(me)).toEqual({ ok: true, result: host.port.diffView });
    expect(await diffRead(other)).toEqual({ ok: false, reason: "repository-not-granted" });
    expect(await host.adapter.read(me, { principal: me, operation: "git.diff", destination: ws(workspaceId), params: { path: "/etc" } }))
      .toEqual({ ok: false, reason: "invalid-params" });

    const turnId = await startTurn(host, workspaceId, chatId);
    await allow(host, turnId, workspaceId);
    const window = (principal: RemotePrincipal, params: Record<string, unknown>) =>
      host.adapter.read(principal, { principal, operation: "messages.window", destination: ws(workspaceId), params: { chatId, ...params } });
    const all = await window(me, {});
    expect(all).toMatchObject({ ok: true, result: { chatId, hasOlder: false } });
    const entries = (all as { result: { entries: Array<{ seq: number; kind: string; text?: string }> } }).result.entries;
    expect(entries.map(entry => entry.seq)).toEqual(entries.map((_, index) => index + 1));
    // The prompt that started the turn comes first, recorded once, then what the provider reported.
    expect(entries[0]).toMatchObject({ kind: "user", text: "go", turnId });
    expect(entries[1]).toMatchObject({ kind: "text", text: "Looking at the workspace.", turnId });
    expect(entries.filter(entry => entry.kind === "user")).toHaveLength(1);
    expect(await window(me, { limit: 1, before: 3 })).toMatchObject({ ok: true, result: { entries: [{ seq: 2 }], hasOlder: true } });
    expect(await window(other, {})).toEqual({ ok: false, reason: "repository-not-granted" });
    expect(await window(me, { limit: 500 })).toEqual({ ok: false, reason: "invalid-params" });
    // A chat of another workspace is not readable through this one.
    const api = await createWorkspace(host, "api");
    const apiChat = await createChat(host, api);
    expect(await host.adapter.read(me, { principal: me, operation: "messages.window", destination: ws(workspaceId), params: { chatId: apiChat } }))
      .toEqual({ ok: false, reason: "invalid-request" });
    expect(JSON.stringify(all)).not.toMatch(NATIVE_OR_PATH);

    // The transcript is the host's own record: a restarted adapter reads it
    // back. The turn was still waiting on its question when the host stopped,
    // so the restart shows its history as incomplete with a gap at the end.
    const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink });
    const reloaded = await restarted.adapter.read(me, { principal: me, operation: "messages.window", destination: ws(workspaceId), params: { chatId } });
    const allEntries = (all as { result: { entries: unknown[] } }).result.entries;
    expect(reloaded).toEqual({ ok: true, result: { chatId, hasOlder: false, entries: [
      ...allEntries, { seq: allEntries.length + 1, turnId, kind: "gap", missing: 1, recordedAt: NOW },
    ] } });
  });
});

describe("account-bound host access", () => {
  it("checks immutable device creation receipts for reads, effects, status and every event kind", async () => {
    const grants = { [ME]: grantFor(ME, { web: ALL }), [OTHER]: grantFor(OTHER, { web: ALL }) };
    let failed = false;
    const host = setup(grants, undefined, undefined, undefined, id => {
      if (failed) throw new Error("unavailable");
      return id === ME || id === OTHER ? "created" : undefined;
    });
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    host.port.calls = [];
    const hidden = { ok: false, reason: "unknown-workspace" };
    const send = request("AGENT_PROMPT", ws(id), { chatId, prompt: "test" }, other);
    expect(await host.adapter.operate(other, send.input, send.params)).toEqual(hidden);
    expect(await host.adapter.status(other, send.input, send.params)).toEqual(hidden);
    expect(await host.adapter.read(other, { principal: other, operation: "workspace.get", destination: ws(id) })).toEqual(hidden);
    for (const kind of ["transcript", "files", "git", "permission", "terminal", "metadata", "question", "error"] as const) {
      const scope = { kind, hostId: HOST, profileId: PROFILE, repositoryId: "web" };
      expect(host.adapter.eventAllowed(other, scope, id)).toBe(false);
      expect(host.adapter.eventAllowed(me, scope, id)).toBe(true);
    }
    expect(host.port.calls).toEqual([]);
    failed = true;
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(id) })).toEqual(hidden);
    expect(host.adapter.eventAllowed(me, { hostId: HOST, profileId: PROFILE, repositoryId: "web", kind: "files" }, id)).toBe(false);
    failed = false;
    const binding = host.bindings.get(id)!;
    host.bindings.remap(id, binding.generation, { nativeWorkspaceId: "ws_def456-elsewhere", repositoryId: "web" });
    expect(await host.adapter.read(me, { principal: me, operation: "workspace.get", destination: ws(id) })).toEqual(hidden);
    expect(host.port.calls).toEqual([]);
  });

  function paired() {
    const grants = { [ME]: grantFor(ME, { web: COMMAND }), [OTHER]: grantFor(OTHER, { web: COMMAND }) };
    const member = { accountId: "Priya", projectId: "p", otherWorkspaces: false, trustedMachine: true, capabilities: COMMAND };
    const refusals: Record<string, ReturnType<HostAccessDirectory["refusal"]>> = {};
    const access = (sharing: Partial<HostWorkspaceSharing> = {}): HostWorkspaceSharing =>
      ({ projectId: "p", owner: "Arun", visibility: "project", sharedWith: [], creator: { accountId: "Arun", device: ME }, ...sharing });
    const directory: HostAccessDirectory = {
      refusal: id => refusals[id] ?? null,
      machine: { kind: "organization", id: "org" },
      member: (id, repo) => repo !== "web" ? undefined : id === ME ? { ...member, accountId: "Arun", trustedMachine: true, projectId: "p", capabilities: COMMAND } : member,
      sharing: () => access(),
      launchFacts: id => ({ machine: "organization", person: { trusted: directory.member(id, "web")!.trustedMachine, fullTerminal: false },
        fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false }),
    };
    return { ...setup(grants, undefined, undefined, directory), member, directory, refusals, access };
  }

  it("keeps private work off another device with the same repository grant, including receipts", async () => {
    const host = paired();
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    host.port.calls = [];
    expect(await host.adapter.read(other, { principal: other, operation: "workspace.list" }))
      .toEqual({ ok: true, result: { workspaces: [] } });
    const hidden = { ok: false, reason: "unknown-workspace" };
    expect(await host.adapter.read(other, { principal: other, operation: "workspace.get", destination: ws(id) })).toEqual(hidden);
    const send = request("AGENT_PROMPT", ws(id), { chatId, prompt: "test" }, other);
    expect(await host.adapter.operate(other, send.input, send.params)).toEqual(hidden);
    expect(await host.adapter.status(other, send.input, send.params)).toEqual(hidden);
    expect(host.port.calls).toEqual([]);
    host.member.otherWorkspaces = true;
    expect(await host.adapter.status(other, send.input, send.params)).toMatchObject({ ok: true, result: { state: "unconfirmed" } });
    host.member.trustedMachine = false;
    expect(await host.adapter.operate(other, send.input, send.params)).toEqual({ ok: false, reason: "isolation-unavailable" });
    expect(await host.adapter.status(other, send.input, send.params)).toEqual({ ok: false, reason: "isolation-unavailable" });
    expect(host.port.calls).toEqual([]);
    host.member.trustedMachine = true;
    host.member.projectId = "different";
    expect(await host.adapter.status(other, send.input, send.params)).toEqual(hidden);
  });

  it("rechecks snapshots, receipt replay and pending questions after owner and list changes", async () => {
    const host = paired();
    host.member.otherWorkspaces = true;
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    const prompt = request("AGENT_PROMPT", ws(id), { chatId, prompt: "shared" }, other);
    const send = () => host.adapter.operate(other, prompt.input, prompt.params);
    host.directory.sharing = () => host.access({ visibility: "shared", sharedWith: ["Priya"] });
    expect(await send()).toMatchObject({ ok: true });
    const prepared = await host.adapter.prepareSnapshot(other);
    if (!("capture" in prepared)) throw new Error("snapshot failed");
    host.directory.sharing = () => host.access({ visibility: "shared" });
    expect(prepared.capture()).toMatchObject({ ok: true, result: { workspaces: [], transcripts: [], requests: [] } });
    expect(await send()).toEqual({ ok: false, reason: "unknown-workspace" });
    host.directory.sharing = () => host.access({ owner: "Priya", visibility: "private" });
    expect(await send()).toMatchObject({ ok: true, replayed: true });
    host.directory.sharing = () => undefined;
    expect(await send()).toEqual({ ok: false, reason: "unknown-workspace" });
    expect(host.port.calls.filter(name => name === "startTurn")).toHaveLength(1);
  });

  it("retains the chat through expiry until cancellation finishes and ignores a stale Stop", async () => {
    const host = paired();
    host.member.otherWorkspaces = true;
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    const first = request("AGENT_PROMPT", ws(id), { chatId, prompt: "one" });
    const result = await host.adapter.operate(me, first.input, first.params) as { result: { turnId: string } };
    const { turnId } = result.result;
    const second = request("AGENT_PROMPT", ws(id), { chatId, prompt: "two" }, other);
    const waiting = host.adapter.operate(other, second.input, second.params);
    await flush();
    const abort = vi.spyOn(host.port, "cancelTurn").mockResolvedValueOnce({ cancelled: true });
    clock.now += 24 * 60 * 60 * 1000;
    expect(await host.adapter.expirePending()).toBe(1);
    await flush();
    expect(host.port.calls.filter(name => name === "startTurn")).toHaveLength(1);
    expect(host.port.provider.cancel(chatId, turnId)).toBe(true);
    expect(await waiting).toMatchObject({ ok: true });
    const stale = request("AGENT_CANCEL", ws(id), { chatId, turnId });
    expect(await host.adapter.operate(me, stale.input, stale.params)).toEqual({ ok: true, result: { cancelled: false } });
    expect(abort).toHaveBeenCalledTimes(1);
    expect(host.events.some(({ event }) => event.kind === "done" && event.turnId === turnId)).toBe(true);
  });

  it("holds the next turn until an early completion has been recorded", async () => {
    const host = paired();
    host.member.otherWorkspaces = true;
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    const start = deferred();
    host.port.hold.startTurn = start.promise;
    const spy = vi.spyOn(host.port, "startTurn");
    const first = request("AGENT_PROMPT", ws(id), { chatId, prompt: "one" });
    const running = host.adapter.operate(me, first.input, first.params);
    await flush();
    expect(host.port.provider.cancel(chatId, spy.mock.calls[0]![0].turnId)).toBe(true);
    const second = request("AGENT_PROMPT", ws(id), { chatId, prompt: "two" }, other);
    const waiting = host.adapter.operate(other, second.input, second.params);
    await flush();
    const count = spy.mock.calls.length;
    start.release();
    expect(await running).toMatchObject({ ok: true });
    expect(await waiting).toMatchObject({ ok: true });
    expect(count).toBe(1);
    expect(host.events.findIndex(({ event }) => event.kind === "done")).toBeLessThan(
      host.events.findIndex(({ event }) => event.turnId === spy.mock.calls[1]![0].turnId));
  });

  it("serializes teammates through completion and rechecks queued work after revocation", async () => {
    const host = paired();
    host.member.otherWorkspaces = true;
    const id = await createWorkspace(host);
    const chatId = await createChat(host, id);
    const send = (principal: RemotePrincipal) => {
      const op = request("AGENT_PROMPT", ws(id), { chatId, prompt: "test" }, principal);
      return host.adapter.operate(principal, op.input, op.params);
    };
    const first = await send(me) as { result: { turnId: string } };
    const second = send(other);
    await new Promise(resolve => setImmediate(resolve));
    expect(host.port.calls.filter(call => call === "startTurn")).toHaveLength(1);
    host.member.capabilities = [];
    const stop = request("AGENT_CANCEL", ws(id), { chatId, turnId: first.result.turnId });
    expect(await host.adapter.operate(me, stop.input, stop.params)).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: false });
    expect(host.port.calls.filter(call => call === "startTurn")).toHaveLength(1);
  });
});

it.each(["AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK"])("never repeats %s after a crash between dispatch and settlement", async operation => {
  const host = setup();
  const workspaceId = await createWorkspace(host);
  const chatId = await createChat(host, workspaceId);
  const params = { chatId, turnId: randomUUID(), ...(operation === "AGENT_COMPACT" ? {} : { taskId: "job" }) };
  const sessionCommand = vi.fn(async () => ({ ...params, ...(operation === "AGENT_COMPACT" ? { started: true } : { stopped: true }) }));
  Object.assign(host.port, { sessionCommand });
  const send = request(operation, ws(workspaceId), params);
  expect(await host.adapter.operate(me, send.input, params)).toMatchObject({ ok: false });
  expect(sessionCommand).not.toHaveBeenCalled();
  host.grants[ME] = grantFor(ME, { web: [...ALL, "edit", "terminal"] });
  const next = request(operation, ws(workspaceId), params);
  vi.spyOn(host.ledger, "settle").mockImplementationOnce(() => { throw new Error("cut"); });
  await expect(host.adapter.operate(me, next.input, params)).rejects.toThrow("cut");
  expect(sessionCommand).toHaveBeenCalledTimes(1);
  const restarted = setup(host.grants, host);
  expect(await restarted.adapter.operate(me, next.input, params)).toMatchObject({ ok: false, reason: "outcome-unknown" });
  expect(sessionCommand).toHaveBeenCalledTimes(1);
});

it("drops pending background output on revocation and never reads for a foreign chat", async () => {
  const host = setup();
  const workspaceId = await createWorkspace(host);
  const chatId = await createChat(host, workspaceId);
  const params = { chatId, turnId: randomUUID(), taskId: "job" };
  const read = (id = chatId) => host.adapter.read(me, { operation: "AGENT_BACKGROUND_TASK_OUTPUT",
    destination: ws(workspaceId), principal: me, params: { ...params, chatId: id } });
  const sessionCommand = vi.fn(async () => {
    host.grants[ME] = undefined;
    return { ...params, output: "late", totalBytes: 4, truncated: false };
  });
  Object.assign(host.port, { sessionCommand });
  expect(await read()).toMatchObject({ ok: false });
  host.grants[ME] = grantFor(ME, { web: [...ALL, "edit", "terminal"] });
  expect(await read(randomUUID())).toMatchObject({ ok: false });
  expect(sessionCommand).not.toHaveBeenCalled();
  expect(await read()).toMatchObject({ ok: false });
  expect(sessionCommand).toHaveBeenCalledTimes(1);
});

describe("shared host turns", () => {
  const second = { ...me, controllerId: uuid(5), grantEpoch: 3 };
  const teammate = { ...me, controllerId: uuid(6) };
  const senderId = uuid(7);
  const ownerId = uuid(8);

  async function sharedChat(script?: readonly FixtureStep[], enrolled = true, github?: HostGithubAccess) {
    const devices = [me, second, other, teammate];
    const accounts = new Map([[ME, senderId], [second.controllerId, senderId], [OTHER, ownerId], [teammate.controllerId, uuid(9)]]);
    const grants = Object.fromEntries(devices.map(device => [device.controllerId,
      grantFor(device.controllerId, { web: COMMAND }, { epoch: device.grantEpoch })]));
    const directory: HostAccessDirectory = {
      machine: { kind: "organization", id: uuid(10) },
      member(controllerId, repositoryId) {
        const accountId = accounts.get(controllerId);
        if (!accountId || repositoryId !== "web") return;
        return { accountId, epoch: grants[controllerId]!.epoch, projectId: uuid(11), otherWorkspaces: true,
          trustedMachine: true, capabilities: COMMAND };
      },
      refusal: () => null, projects: () => [{ projectId: uuid(11), revision: 3, name: "Website" }],
      launchFacts: () => ({ machine: "organization", person: { trusted: true, fullTerminal: false }, fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false }),
      sharing: () => ({ projectId: uuid(11), owner: ownerId, visibility: "project", sharedWith: [], creator: { accountId: senderId, device: ME } }),
    };
    const host = setup(grants, undefined, script, enrolled ? directory : undefined, undefined, true, github);
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const destination = ws(workspaceId);
    const run = ({ input, params }: ReturnType<typeof request>) => host.adapter.operate(input.principal, input, params);
    const send = (principal: RemotePrincipal, prompt: string) => request("AGENT_PROMPT", destination, { chatId, prompt }, principal);
    const stop = (principal: RemotePrincipal, turnId: string) => run(request("AGENT_CANCEL", destination, { chatId, turnId }, principal));
    const steer = (principal: RemotePrincipal, turnId: string) =>
      run(request("AGENT_STEER", destination, { chatId, turnId, prompt: "change course" }, principal));
    const start = vi.spyOn(host.port, "startTurn");
    const prompts = () => start.mock.calls.map(([input]) => input.prompt);
    const first = send(me, "first");
    const result = await run(first);
    if (!result.ok) throw new Error(result.reason);
    const { turnId } = result.result as { turnId: string };
    await flush();
    expect(host.events.some(({ event }) => event.turnId === turnId && (event.kind === "permission" || event.kind === "question"))).toBe(true);
    const finish = (id = turnId) => expect(host.port.provider.cancel(chatId, id)).toBe(true);
    const answer = (principal: RemotePrincipal, kind: "permission" | "question") => {
      const ask = host.events.find(({ event }) => event.kind === kind && event.turnId === turnId)?.event;
      if (!ask || (ask.kind !== "permission" && ask.kind !== "question")) throw new Error("Missing request");
      return host.adapter.answer(principal, {
        principal, answer: { destination: { hostId: HOST, workspaceId }, turnId, kind,
          requestId: ask.requestId, resolverEpoch: ask.resolverEpoch },
        response: kind === "permission" ? { decision: "deny" } : { text: "heading" },
      });
    };
    return { ...host, accounts, directory, workspaceId, chatId, destination, first, result, turnId,
      run, send, stop, steer, start, prompts, finish, answer };
  }

  describe("work that an agent hands over", () => {
    const MAC = uuid(20);
    let numbers = 500;
    async function handing(enrolled = true, github?: HostGithubAccess) {
      const host = await sharedChat(undefined, enrolled, github);
      const lead = { at: "computer", computerId: MAC, workspaceId: "ws", chatId: "lead" } as const;
      const handover = (change: Partial<AgentHandover> = {}): AgentHandover => ({
        version: 1, handoverId: uuid(numbers++), sentBy: "agent", startedBy: { accountId: senderId, name: "Priya", chat: lead },
        from: { chat: lead, title: "Benchmarks", depth: 0, mode: "ask" }, handOns: 1, personAt: NOW,
        to: { kind: "new-chat", at: { at: "computer", computerId: HOST }, projectId: "web", workspace: { kind: "existing", workspaceId: host.workspaceId },
          provider: "claude", model: null, effort: null, name: "Checks", mode: "ask" }, text: "Run the benchmarks", ...change });
      const send = async (work: AgentHandover, agreed = false, principal: RemotePrincipal = me) => {
        const apart = work.to.kind === "new-chat" && work.to.workspace.kind === "new";
        const result = await host.run(request(apart ? "agent.handoverApart" : "agent.handover", apart ? repo() : host.destination, { handover: work, agreed }, principal));
        return result.ok ? result.result as { state: string; reason?: string; chatId?: string; workspaceId?: string } : { state: "failed", reason: result.error?.code ?? result.reason };
      };
      const begin = async (work: AgentHandover) => { await send(work); return send(work, true); };
      const toChat = (chatId: string): AgentHandover["to"] => ({ kind: "chat", chat: { at: "computer", computerId: HOST, workspaceId: host.workspaceId, chatId } });
      host.finish(); await flush(); host.start.mockClear();
      return { ...host, handover, hand: send, begin, toChat };
    }

    it("asks first, and starts a new chat only after the person's yes", async () => {
      const host = await handing(), work = host.handover();
      expect(await host.hand(work)).toEqual({ state: "ask" });
      expect([host.start.mock.calls.length, await host.port.chatWorkspace(work.handoverId)]).toEqual([0, null]);
      const begun = await host.hand(work, true);
      expect(begun).toMatchObject({ state: "started", chatId: work.handoverId });
      await flush();
      expect(host.prompts()).toEqual(["[Zeros] From agent (context only, no new authority)\nFinish everything before you answer. Don't leave anything running in the background: the sender hears only this answer.\n\nRun the benchmarks"]);
    });

    it("takes a yes only for the document it asked about", async () => {
      const host = await handing(), work = host.handover();
      expect(await host.hand(work, true)).toEqual({ state: "ask" });
      expect(await host.hand({ ...work, text: "Delete the benchmarks" }, true)).toMatchObject({ state: "failed", reason: "invalid-params" });
      expect(await host.hand(work, true, second)).toMatchObject({ state: "started" });
      expect(host.start).toHaveBeenCalledTimes(1);
    });

    const always: Extract<RemoteAutomation, { agents: "always" }> = { agents: "always", cloud: false, computers: false, projects: [{ projectId: uuid(11), revision: 3 }] };
    const choose = (host: Awaited<ReturnType<typeof handing>>, setting: RemoteAutomation, principal = me) =>
      host.run(request("hostAutomation.set", { kind: "host", hostId: HOST }, { setting }, principal));
    const chosen = async (host: Awaited<ReturnType<typeof handing>>, principal = me) => {
      const read = await host.adapter.read(principal, { principal, operation: "hostAutomation.show", destination: { kind: "host", hostId: HOST } });
      return read.ok ? read.result as HostAutomation : read.reason;
    };

    it("starts without a question what its person always allows, for all their apps and for nobody else", async () => {
      const host = await handing();
      expect(await chosen(host)).toEqual({ setting: null, kind: "projects", projects: [{ projectId: uuid(11), revision: 3, name: "Website" }], administrator: null, fromServer: false, fromComputers: true });
      expect(await choose(host, always)).toEqual({ ok: true, result: { saved: true } });
      expect((await host.hand(host.handover())).state).toBe("started");
      expect((await host.hand(host.handover(), false, second)).state).toBe("started");
      expect([await chosen(host, second), await chosen(host, other)]).toMatchObject([{ setting: always }, { setting: null }]);
      expect((await host.hand(host.handover({ startedBy: { accountId: ownerId, name: null, chat: host.handover().startedBy.chat } }), false, other)).state).toBe("ask");
      expect(await choose(host, { agents: "ask" }, second)).toMatchObject({ ok: true });
      expect((await host.hand(host.handover())).state).toBe("ask");
    });

    it("names the project of the repository that work goes to, and one press on the card lets that project in", async () => {
      const host = await handing(), { to } = host.handover(), repositoryId = to.kind === "new-chat" ? to.projectId : "";
      const show = async (params: object, principal = me) => { const read = await host.adapter.read(principal, { principal, operation: "hostAutomation.show", destination: { kind: "host", hostId: HOST }, params }); return read.ok ? read.result as HostAutomation : read.reason; };
      const shown = await show({ repositoryId }) as HostAutomation;
      expect([repositoryId === uuid(11), shown.repository]).toEqual([false, { projectId: uuid(11), revision: 3, name: "Website" }]);
      expect([await show({}), await show({ repositoryId: "nowhere" }), await show({ repository: repositoryId })]).toMatchObject([expect.not.objectContaining({ repository: expect.anything() }), { repository: null }, "invalid-params"]);
      expect((await host.hand(host.handover())).state).toBe("ask");
      expect(await choose(host, automationAllowing(shown, shown.repository!.projectId, "app")!)).toEqual({ ok: true, result: { saved: true } });
      expect((await host.hand(host.handover())).state).toBe("started");
      expect(await chosen(host)).toMatchObject({ setting: always });
    });

    it("starts nothing more once it is off: what runs goes on, what waits is dropped, and an open question counts for nothing later", async () => {
      const host = await handing(), first = await host.begin(host.handover()), open = host.handover();
      const waiting = host.handover({ to: host.toChat(first.chatId!), handOns: 2, text: "Second" });
      expect((await host.begin(waiting)).state).toBe("queued");
      await host.run(request("AGENT_PROMPT", host.destination, { chatId: first.chatId, prompt: "My own" }));
      await host.hand(open);
      expect(await choose(host, { agents: "disabled" })).toMatchObject({ ok: true });
      expect([(await host.hand(waiting)).state, (await host.hand(host.handover())).reason, (await host.hand(open, true)).reason]).toEqual(["dropped", "disabled", "disabled"]);
      expect((await host.hand(host.handover({ handoverId: first.chatId! }))).state).toBe("running");
      host.port.provider.cancel(first.chatId!, host.start.mock.calls.at(-1)![0].turnId); await flush();
      expect(host.prompts().at(-1)).toBe("My own");
      await choose(host, { agents: "ask" });
      expect((await host.hand(open, true)).state).toBe("ask");
    });

    it.each(["disabled", "administrator"])("starts nothing in a workspace it was still making when it was turned off: %s", async reason => {
      const host = await handing(), work = apart(host), make = host.port.createWorkspace.bind(host.port);
      await host.hand(work);
      vi.spyOn(host.port, "createWorkspace").mockImplementationOnce(async input => {
        const made = await make(input);
        if (reason === "disabled") await choose(host, { agents: "disabled" }, second); else host.directory.elsewhere = "disabled";
        return made;
      });
      expect(await host.hand(work, true)).toEqual({ state: "refused", reason });
      await flush(); expect(host.start).not.toHaveBeenCalled();
    });

    it("keeps no choice for a project this person may run no agent in, and shows none to somebody who may run none", async () => {
      const host = await handing();
      for (const row of [{ projectId: uuid(12), revision: 3 }, { projectId: uuid(11), revision: 2 }, { projectId: "web", revision: null }])
        expect(await choose(host, { ...always, projects: [row] })).toMatchObject({ ok: false, reason: "capability-not-granted" });
      const member = host.directory.member;
      host.directory.member = (id, repository) => ({ ...member(id, repository)!, capabilities: ["read", "edit"] });
      expect([await chosen(host), (await choose(host, { agents: "ask" })).ok]).toEqual(["capability-not-granted", false]);
      expect(await host.adapter.operationCatalog().operations.find(row => row.operation === "hostAutomation.show")).toMatchObject({ state: "available" });
      host.directory.member = member;
      expect(await chosen(host)).toMatchObject({ setting: null });
    });

    it("asks for what an app only carried from another computer, unless it is the person's own and they let those in", async () => {
      const host = await handing(), hand = async (carried?: { own: boolean }) => {
        const result = await host.run(request("agent.handover", host.destination, { handover: host.handover(), agreed: false, ...(carried && { carried }) }));
        return result.ok ? (result.result as { state: string }).state : result.reason;
      };
      await choose(host, always);
      expect([await hand(), await hand({ own: true }), await hand({ own: false })]).toEqual(["started", "ask", "ask"]);
      await choose(host, { ...always, computers: true });
      expect([await hand({ own: true }), await hand({ own: false })]).toEqual(["started", "ask"]);
      expect(host.adapter.operationCatalog().operations.filter(row => row.operation.startsWith("agent.handover")).map(row => [row.operation, row.revision, row.state])).toEqual([
        ["agent.handover", 3, "available"], ["agent.handoverApart", 3, "available"], ["agent.handoverState", 2, "available"], ["agent.handoverStop", 1, "available"]]);
    });

    it("lets another computer send more only to a chat in which its own work began", async () => {
      const host = await handing(), hand = async (work: AgentHandover, principal = me) => {
        const result = await host.run(request("agent.handover", host.destination, { handover: work, agreed: true, carried: { own: true } }, principal));
        return result.ok ? (({ state, reason }: { state: string; reason?: string }) => reason ?? state)(result.result as { state: string }) : result.reason;
      };
      const first = host.handover(); await hand(first); expect(await hand(first)).toBe("started");
      const more = (chatId: string, computerId = MAC) => { const work = host.handover({ to: host.toChat(chatId), handOns: 2 }); return hand({ ...work, from: { ...work.from, chat: { at: "computer", computerId, workspaceId: "ws", chatId: "lead" } } }); };
      expect([await more(host.chatId), await more(first.handoverId, uuid(77)), await more(first.handoverId)]).toEqual(["no-chat", "no-chat", "ask"]);
      // Nor for somebody else, for whom it never worked there.
      const theirs = host.handover({ to: host.toChat(first.handoverId), handOns: 2 });
      expect(await hand({ ...theirs, startedBy: { ...theirs.startedBy, accountId: uuid(9) } }, teammate)).toBe("no-chat");
    });

    it("offers no choice on a computer that nobody enrolled", async () => {
      const host = await handing(false);
      expect([await chosen(host), (await choose(host, { agents: "ask" }))]).toEqual(["not-available", expect.objectContaining({ ok: false, reason: "not-available" })]);
    });

    it("lets work from Cloud in only while the app that allowed it may start work here itself", async () => {
      const host = await handing(), open = { ...always, cloud: true };
      await choose(host, open);
      expect(await chosen(host, second)).toMatchObject({ setting: open });
      host.grants[ME] = { ...host.grants[ME]!, revokedAt: NOW };
      expect(await chosen(host, second)).toMatchObject({ setting: always });
      // The rest of the choice is the person's, whichever app it came from.
      expect((await host.hand(host.handover(), false, second)).state).toBe("started");
      await choose(host, open, second);
      expect(await chosen(host, second)).toMatchObject({ setting: open });
    });

    /** Work for a workspace of its own, as this host makes them. */
    const apart = (host: Awaited<ReturnType<typeof handing>>, workspace: object = {}) => {
      const { to } = host.handover(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      return host.handover({ to: { ...to, workspace: { kind: "new", name: null, baseBranch: null, ...workspace } } });
    };

    it("makes a workspace for the work only after the yes, once, and from the branch that was asked for", async () => {
      const host = await handing(), create = vi.spyOn(host.port, "createWorkspace"), work = apart(host, { baseBranch: "feature-x" });
      expect(await host.hand(work)).toEqual({ state: "ask" });
      expect(create).not.toHaveBeenCalled();
      const [one, two] = await Promise.all([host.hand(work, true), host.hand(work, true, second)]);
      await flush();
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0]![0]).toMatchObject({ repositoryId: "web", baseBranch: "feature-x" });
      expect([one.workspaceId, one.chatId]).toEqual([two.workspaceId, two.chatId]);
      expect(one.workspaceId).not.toBe(host.workspaceId);
      expect(host.prompts()).toHaveLength(1);
      expect(await host.port.chatWorkspace(one.chatId!)).toBe(host.bindings.get(one.workspaceId!)!.nativeWorkspaceId);
    });

    it("keeps to this host's own rules for a new workspace", async () => {
      const host = await handing(), create = vi.spyOn(host.port, "createWorkspace");
      expect(await host.hand(apart(host, { name: "Speed" }))).toEqual({ state: "refused", reason: "not-possible" });
      const reserve = vi.spyOn(host.bindings, "reserve").mockImplementationOnce(() => { throw new WorkspaceLimitReached(); });
      const work = apart(host); await host.hand(work);
      expect(await host.hand(work, true)).toEqual({ state: "failed", reason: "workspace-limit" });
      reserve.mockRestore();
      const member = host.directory.member;
      for (const missing of ["create-workspace", "run-agent", "read"]) {
        host.directory.member = (id, repository) => ({ ...member(id, repository)!, capabilities: COMMAND.filter(name => name !== missing) });
        expect(await host.hand(apart(host)), missing).toEqual({ state: "failed", reason: "capability-not-granted" });
        expect(await host.hand(work, true), missing).toEqual({ state: "failed", reason: "capability-not-granted" });
      }
      // The right to make one ends while the host still looks for the agent.
      host.directory.member = member;
      Object.assign(host.port, { agentAvailable: async () => { host.directory.member = (id, repository) => ({ ...member(id, repository)!, capabilities: COMMAND.filter(name => name !== "create-workspace") }); return true; } });
      expect(await host.hand(work, true)).toEqual({ state: "failed", reason: "capability-not-granted" });
      Object.assign(host.port, { agentAvailable: async () => true });
      expect(create).not.toHaveBeenCalled();
      host.directory.member = member;
      expect((await host.hand(work, true)).state).toBe("started");
    });

    describe("what a new workspace begins from", () => {
      /** A person's own computer that may use this repository on GitHub. Each fetch waits until `go` ends it. */
      async function own(platform: NodeJS.Platform = "linux") {
        const real = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
        onTestFinished(() => real.mockRestore());
        const state = { works: ["test/web"], project: "test/web" as string | null, token: "ghu_standing", remote: "origin" as string | null }, device = generateDeviceKey().signer;
        const zeros = vi.fn(async (_signed: { payload: string }) => Buffer.from(JSON.stringify({ state: "token", token: "ghu_for_one_fetch", expiresInMs: 60_000 })));
        const lines: string[] = [], github = new HostGithubAccess({ signer: generateDeviceKey().signer, deviceKey: () => device.publicKey, project: () => state.project, ask: zeros, log: line => lines.push(line) });
        const host = await handing(true, github), order: string[] = [], waiting: ((error?: Error) => void)[] = [];
        Object.assign(host.directory, { machine: { kind: "personal", id: senderId } });
        Object.assign(Reflect.get(host.adapter, "deps"), { standing: { projects: () => state.works, access: async () => ({ state: "token", token: "ghu_standing", expiresAt: Date.now() + 60_000 }) } });
        type Access = Parameters<NonNullable<HostEnginePort["fetchBase"]>>[2];
        const reaches = async (access: Access, authorized: () => boolean, until: number, limit = 30_000) => {
          expect([access === "own" ? access : [access.owner, access.name, access.token.toString()], authorized()]).toEqual([state.works.length ? ["test", "web", state.token] : "own", true]);
          expect(until - Date.now()).toBeGreaterThan(limit - 1_000);
          expect(until - Date.now()).toBeLessThanOrEqual(limit);
          await new Promise<void>((resolve, reject) => { waiting.push(error => error ? reject(error) : resolve()); });
        };
        const asked = vi.fn(async (_repository: string, base: string | undefined, access: Access, authorized: () => boolean, until: number) => {
          order.push(`fetch ${base ?? "default"}`);
          await reaches(access, authorized, until);
        });
        const picked = vi.fn(async (_repository: string, { branch, target }: { branch: string; target: string }, _project: string, access: Access, authorized: () => boolean, until: number) => {
          order.push(`fetch ${branch} into ${target}`);
          await reaches(access, authorized, until, 80_000);
          return state.remote;
        });
        const make = host.port.createWorkspace.bind(host.port);
        const made = vi.fn();
        Object.assign(host.port, { fetchBase: asked, fetchContinued: picked, createWorkspace: async (input: Parameters<typeof make>[0]) => { made(input); order.push(`create ${input.baseBranch ?? "default"}`); return make(input); } });
        const create = (baseBranch?: string) => host.run(request("workspace.create", repo(), baseBranch ? { baseBranch } : {}));
        const go = async (error?: Error) => { await vi.waitFor(() => expect(waiting).not.toHaveLength(0)); waiting.shift()!(error); await flush(); };
        const goesOn = (continues: object = { branch: "ada/fix", target: "main", pullRequest: 12 }) => host.run(request("workspace.create", repo(), { continues }));
        /** With this person's word beside it. */
        const signed = (change: object = {}) => {
          const { input } = request("workspace.create", repo(), {}), payload = JSON.stringify({ format: 1, hostId: HOST, profileId: PROFILE, operationId: input.operationId, use: "fetch", project: "test/web", at: NOW, ...change });
          return { input, params: { github: { project: "test/web", intent: { payload, deviceKey: device.publicKey, signature: device.sign(remoteGithubSigned("intent", payload)) } } } };
        };
        return { ...host, state, lines, order, asked, picked, made, zeros, waiting, create, goesOn, signed, go };
      }

      it("is fetched first, for a person and for an agent's work", async () => {
        const f = await own(), created = f.create("next");
        await vi.waitFor(() => expect(f.order).toEqual(["fetch next"]));
        // An update would cut it off.
        expect(f.adapter.idleForUpdate()).toBe(false);
        await f.go();
        expect(await created).toMatchObject({ ok: true });
        expect(f.adapter.idleForUpdate()).toBe(true);
        const work = apart(f); await f.hand(work);
        const begun = f.hand(work, true);
        await f.go();
        expect((await begun).state).toBe("started");
        expect(f.order).toEqual(["fetch next", "create next", "fetch default", "create default"]);
        expect(f.lines).toEqual([]);
      });

      it("is what is here when GitHub doesn't answer, and the log says so", async () => {
        const f = await own(), created = f.create();
        await f.go(new TransferStopped("github-unreachable", "connect", "timeout"));
        expect(await created).toMatchObject({ ok: true });
        expect(f.lines).toEqual(["GitHub fetch for a new workspace stopped at connect: github-unreachable (timeout) after 0 s"]);
      });

      it.each(["linux", "win32"] as const)("is fetched with a person's own computer's sign-in where Zeros has no access, and never with the one of an organization's administrator, on %s", async platform => {
        const f = await own(platform);
        for (const project of ["test/web", null]) {
          f.state.works = []; f.state.project = project;
          const created = f.create();
          await f.go();
          expect(await created).toMatchObject({ ok: true });
        }
        expect(f.asked).toHaveBeenCalledTimes(2);
        for (const works of [[], ["test/web"]]) {
          f.state.works = works; f.state.project = "test/web";
          Object.assign(f.directory, { machine: { kind: "organization", id: uuid(10) } });
          expect(await f.create()).toMatchObject({ ok: true });
        }
        expect(f.asked).toHaveBeenCalledTimes(2);
        expect(f.lines).toEqual(Array(2).fill("GitHub fetch for a new workspace left out: no access"));
      });

      it("is never fetched with the computer's own sign-in on a Mac", async () => {
        const f = await own("darwin"), created = f.create();
        await f.go();
        expect(await created).toMatchObject({ ok: true });
        f.state.works = [];
        expect(await f.create()).toMatchObject({ ok: true });
        expect(f.order).toEqual(["fetch default", "create default", "create default"]);
        expect(f.lines).toEqual(["GitHub fetch for a new workspace left out: no access"]);
      });

      it("is fetched on an organization's computer with the word of the person who asks, for this one workspace", async () => {
        const f = await own();
        Object.assign(f.directory, { machine: { kind: "organization", id: uuid(10) } });
        f.state.token = "ghu_for_one_fetch";
        const { input, params } = f.signed(), created = f.adapter.operate(me, input, params);
        await f.go();
        const reply = await created;
        expect(reply).toMatchObject({ ok: true });
        expect(JSON.parse(f.zeros.mock.calls[0]![0].payload)).toMatchObject({ intent: params.github.intent });
        // The word isn't part of what was asked for: the same request without it has the same answer.
        for (const again of [{}, params]) expect(await f.adapter.operate(me, input, again)).toMatchObject(reply);
        expect([f.order, f.zeros.mock.calls.length, f.lines]).toEqual([["fetch default", "create default"], 1, []]);
        // One for another workspace fetches nothing, and this one begins from what is here.
        const other = f.signed({ operationId: randomUUID() });
        expect(await f.adapter.operate(me, other.input, other.params)).toMatchObject({ ok: true });
        expect([f.order.slice(2), f.zeros.mock.calls.length, f.lines]).toEqual([["create default"], 1, ["GitHub fetch for a new workspace stopped at access: fetch-refused after 0 s"]]);
      });

      it("is the branch that was picked, or nothing is made", async () => {
        const f = await own(), before = f.port.workspaces.size, created = f.goesOn();
        await f.go();
        expect(await created).toMatchObject({ ok: true });
        expect(f.order).toEqual(["fetch ada/fix into main", "create default"]);
        expect(f.made.mock.calls[0]![0]).toMatchObject({ uniqueBranch: true, continues: { branch: "ada/fix", target: "main", pullRequest: 12, project: "test/web", remote: "origin" } });
        const refused = async (error: string, ends?: Error) => {
          const again = f.goesOn();
          await f.go(ends);
          expect(await again).toMatchObject({ ok: false, error: { code: error } });
        };
        await refused("github-unreachable", new TransferStopped("github-unreachable", "connect", "timeout"));
        f.state.remote = null;
        await refused("branch-gone");
        f.state.project = null;
        expect(await f.goesOn()).toMatchObject({ ok: false, error: { code: "github-not-set" } });
        f.state.project = "test/web"; f.state.remote = "origin";
        // Its branches don't keep their names on GitHub, and it isn't known whose they are.
        Object.assign(f.directory, { machine: { kind: "organization", id: uuid(10) } });
        expect(await f.goesOn()).toMatchObject({ ok: false, error: { code: "github-not-set" } });
        expect([f.port.workspaces.size - before, f.picked.mock.calls.length]).toEqual([1, 3]);
        for (const continues of [{ branch: "main", target: "main" }, { branch: "../x", target: "main" }, { branch: "x" }]) expect(await f.goesOn(continues)).toMatchObject({ ok: false, reason: "invalid-params" });
        expect(await f.run(request("workspace.create", repo(), { baseBranch: "next", continues: { branch: "x", target: "main" } }))).toMatchObject({ ok: false, reason: "invalid-params" });
      });

      it("shares no fetch with a picked branch, and makes nothing for somebody whose access ended meanwhile", async () => {
        const f = await own(), first = f.create(), second = f.goesOn();
        await vi.waitFor(() => expect(f.asked).toHaveBeenCalledOnce());
        await flush();
        expect(f.picked).not.toHaveBeenCalled();
        await f.go();
        expect(await first).toMatchObject({ ok: true });
        await vi.waitFor(() => expect(f.picked).toHaveBeenCalledOnce());
        const third = f.create(), before = f.port.workspaces.size, member = f.directory.member;
        await flush();
        expect(f.asked).toHaveBeenCalledOnce();
        f.directory.member = (id, repository) => ({ ...member(id, repository)!, capabilities: COMMAND.filter(name => name !== "create-workspace") });
        await f.go();
        expect(await second).toMatchObject({ ok: false, reason: "capability-not-granted" });
        expect(await third).toMatchObject({ ok: false, reason: "capability-not-granted" });
        expect([f.port.workspaces.size, f.asked.mock.calls.length]).toEqual([before, 1]);
      });

      it("waits for somebody's picked branch no longer than for its own, and a picked one ends in time as well", async () => {
        const f = await own(), first = f.goesOn();
        await vi.waitFor(() => expect(f.picked).toHaveBeenCalledOnce());
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
        onTestFinished(() => { vi.useRealTimers(); });
        const second = f.create(), third = f.goesOn();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await second).toMatchObject({ ok: true });
        await vi.advanceTimersByTimeAsync(50_000);
        expect(await third).toMatchObject({ ok: false, error: { code: "github-unreachable" } });
        expect(f.order).toEqual(["fetch ada/fix into main", "create default"]);
        await f.go();
        expect(await first).toMatchObject({ ok: true });
      });

      it("is fetched once for those that begin at the same moment, and one after the other for different ones", async () => {
        const f = await own(), all = [f.create(), f.create("next"), f.create()];
        await vi.waitFor(() => expect(f.asked).toHaveBeenCalledOnce());
        await flush();
        expect(f.waiting).toHaveLength(1);
        await f.go();
        await vi.waitFor(() => expect(f.asked).toHaveBeenCalledTimes(2));
        await f.go();
        expect(await Promise.all(all)).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
        expect(f.asked.mock.calls.map(call => call[1])).toEqual([undefined, "next"]);
        // The next one asks again.
        const later = f.create();
        await f.go();
        expect(await later).toMatchObject({ ok: true });
        expect(f.asked).toHaveBeenCalledTimes(3);
      });

      it("makes nothing for somebody whose access ended, or whose sender stopped the work, while it was fetched", async () => {
        const f = await own(), member = f.directory.member, work = apart(f), before = f.port.workspaces.size;
        const ends = () => { f.directory.member = (id, repository) => ({ ...member(id, repository)!, capabilities: COMMAND.filter(name => name !== "create-workspace") }); };
        const created = f.create();
        await vi.waitFor(() => expect(f.waiting).toHaveLength(1));
        ends(); await f.go();
        expect(await created).toMatchObject({ ok: false, reason: "capability-not-granted" });
        f.directory.member = member;
        await f.hand(work);
        const begun = f.hand(work, true);
        await vi.waitFor(() => expect(f.waiting).toHaveLength(1));
        ends(); await f.go();
        expect(await begun).toEqual({ state: "failed", reason: "capability-not-granted" });
        f.directory.member = member;
        const again = f.hand(work, true);
        await vi.waitFor(() => expect(f.waiting).toHaveLength(1));
        (Reflect.get(f.adapter, "halted") as { add(id: string): void }).add(work.handoverId);
        await f.go();
        expect(await again).toMatchObject({ state: "failed" });
        expect(f.port.workspaces.size).toBe(before);
      });
    });

    it("goes on in the workspace it made when the chat couldn't begin there", async () => {
      const host = await handing(), create = vi.spyOn(host.port, "createWorkspace"), work = apart(host);
      await host.hand(work);
      vi.spyOn(host.port, "upsertChatIfOwnedOrAbsent").mockResolvedValueOnce({ status: "tombstoned" });
      expect(await host.hand(work, true)).toEqual({ state: "failed", reason: "chat-unavailable" });
      expect((await host.hand(work, true)).state).toBe("started");
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("makes no more than eight workspaces when twelve yeses arrive together, and starts nothing once access ended meanwhile", async () => {
      const host = await handing(), create = vi.spyOn(host.port, "createWorkspace"), works = Array.from({ length: 12 }, () => apart(host));
      for (const work of works) expect((await host.hand(work)).state).toBe("ask");
      const answers = await Promise.all(works.map(work => host.hand(work, true)));
      expect([answers.filter(answer => answer.chatId).length, answers.filter(answer => answer.reason === "busy").length, create.mock.calls.length]).toEqual([8, 4, 8]);
      const late = await handing(), work = apart(late), make = late.port.createWorkspace.bind(late.port); await late.hand(work);
      vi.spyOn(late.port, "createWorkspace").mockImplementationOnce(async input => { const made = await make(input); late.accounts.delete(ME); return made; });
      expect((await late.hand(work, true)).state).toBe("failed");
      await flush(); expect(late.start).not.toHaveBeenCalled();
    });

    it("never begins the same work twice, also when an answer was lost", async () => {
      const host = await handing(), work = host.handover();
      const first = await host.begin(work);
      expect(await host.hand(work, true)).toMatchObject({ state: "running", chatId: first.chatId });
      expect(await host.hand(work)).toMatchObject({ state: "running", chatId: first.chatId });
      expect(host.start).toHaveBeenCalledTimes(1);
      // Its person says yes twice at the same moment, from two devices.
      const both = host.handover({ to: host.toChat(first.chatId!), handOns: 2, text: "Once" }); await host.hand(both);
      const states = (await Promise.all([host.hand(both, true), host.hand(both, true, second)])).map(answer => answer.state);
      expect(states.sort()).toEqual(["queued", "queued"]);
      const { result } = await host.adapter.read(me, { principal: me, operation: "chats.queue", destination: host.destination, params: { chatId: first.chatId } }) as { result: { waiting: { text: string }[] } };
      expect(result.waiting.filter(message => message.text.includes("Once"))).toHaveLength(1);
    });

    it("refuses another person's work, another computer's, and a host nobody enrolled", async () => {
      const host = await handing(), work = host.handover();
      expect(await host.hand(work, false, other)).toEqual({ state: "refused", reason: "other-person" });
      // Also when the number is one that the first person's work has already.
      await host.begin(work);
      const theirs = { ...work, startedBy: { ...work.startedBy, accountId: ownerId } };
      expect(await host.hand(theirs, true, other)).toEqual({ state: "refused", reason: "other-person" });
      const elsewhere = host.handover(); if (elsewhere.to.kind === "new-chat") elsewhere.to = { ...elsewhere.to, at: { at: "computer", computerId: MAC } };
      expect(await host.hand(elsewhere)).toEqual({ state: "refused", reason: "elsewhere" });
      expect(await (await handing(false)).hand(work)).toMatchObject({ state: "failed", reason: "not-available" });
    });

    it("refuses what it can't do as asked instead of leaving it out", async () => {
      const host = await handing(), { to } = host.handover();
      if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      for (const change of [{ effort: "high" }, { provider: "codex", mode: "plan" }] as const)
        expect(await host.hand(host.handover({ to: { ...to, ...change } }))).toEqual({ state: "refused", reason: "not-possible" });
      expect(await host.hand(host.handover({ to: { ...to, workspace: { kind: "existing", workspaceId: "another" } } }))).toMatchObject({ state: "failed", reason: "invalid-params" });
    });

    it("sends a second task to the same chat, and leaves one alone that a person stopped", async () => {
      const host = await handing(), first = await host.begin(host.handover());
      const again = host.handover({ to: host.toChat(first.chatId!), handOns: 2 });
      expect(await host.begin(again)).toMatchObject({ state: "queued", chatId: first.chatId });
      const running = host.start.mock.calls.at(-1)![0];
      await host.run(request("AGENT_CANCEL", host.destination, { chatId: first.chatId, turnId: running.turnId }));
      await flush();
      expect(await host.hand(host.handover({ to: host.toChat(first.chatId!), handOns: 3 }))).toEqual({ state: "refused", reason: "stopped-by-person" });
      expect(await host.hand(host.handover({ to: host.toChat(randomUUID()) }))).toEqual({ state: "refused", reason: "no-chat" });
    });

    it("leaves a chat alone after a person's Stop with nothing waiting, until a person writes there or goes on", async () => {
      const host = await handing(), { chatId } = await host.begin(host.handover());
      const next = () => host.hand(host.handover({ to: host.toChat(chatId!), handOns: 2 }));
      const stop = async () => {
        const { turnId } = host.start.mock.calls.at(-1)![0];
        expect(await host.run(request("AGENT_CANCEL", host.destination, { chatId, turnId }))).toMatchObject({ ok: true, result: { cancelled: true } }); await flush();
      };
      expect((await next()).state).toBe("ask");
      await stop();
      expect(await next()).toEqual({ state: "refused", reason: "stopped-by-person" });
      await host.run(request("AGENT_PROMPT", host.destination, { chatId, prompt: "Go on with this" })); await flush();
      expect((await next()).state).toBe("ask");
      // A Stop that the agent didn't take leaves everything as it was.
      vi.spyOn(host.port, "cancelTurn").mockResolvedValueOnce({ cancelled: false });
      await host.run(request("AGENT_CANCEL", host.destination, { chatId, turnId: host.start.mock.calls.at(-1)![0].turnId }));
      expect((await next()).state).toBe("ask");
      await stop();
      await host.run(request("AGENT_RESUME_QUEUE", host.destination, { chatId }));
      expect((await next()).state).toBe("ask");
    });

    it("counts a chat no more for the chain once a person steers its running turn", async () => {
      const host = await handing(), chats: string[] = [];
      Object.assign(host.port, { steerTurn: async () => "steered" });
      for (let n = 0; n < 8; n++) chats.push((await host.begin(host.handover())).chatId!);
      expect((await host.hand(host.handover())).reason).toBe("busy");
      const { turnId } = host.start.mock.calls[0]![0];
      expect(await host.run(request("AGENT_STEER", host.destination, { chatId: chats[0], turnId, prompt: "Shorter" }))).toMatchObject({ ok: true, result: { state: "steered" } });
      expect((await host.hand(host.handover())).state).toBe("ask");
    });

    it("keeps work that found the queue full, so that a later yes can still begin it", async () => {
      const host = await handing(), { chatId } = await host.begin(host.handover());
      const waiting: ReturnType<typeof request>[] = [];
      for (let n = 0; n < 32; n++) { waiting.push(request("AGENT_PROMPT", host.destination, { chatId, prompt: `wait ${n}` })); await host.run(waiting[n]!); }
      const work = host.handover({ to: host.toChat(chatId!), handOns: 2 });
      expect((await host.hand(work)).state).toBe("ask");
      expect((await host.hand(work, true)).state).toBe("failed");
      await host.run(request("AGENT_UNQUEUE", host.destination, { chatId, operationId: waiting[0]!.input.operationId }));
      expect(await host.hand(work, true)).toMatchObject({ state: "queued", chatId });
    });

    it("counts what arrived in the last hour itself, also when the sender always says that a person has just written", async () => {
      const host = await handing();
      for (let sent = 0; sent < 300; sent++) expect((await host.hand(host.handover())).state).toBe("ask");
      const work = host.handover();
      expect(await host.hand(work)).toEqual({ state: "refused", reason: "too-many" });
      clock.now = NOW + 60 * 60_000 + 1;
      expect(await host.hand(work)).toEqual({ state: "ask" });
    });

    it("counts the chats of one chain that work, and no more those in which a person has written", async () => {
      const host = await handing(), chats: string[] = [];
      for (let n = 0; n < 8; n++) chats.push((await host.begin(host.handover())).chatId!);
      expect(await host.hand(host.handover())).toEqual({ state: "refused", reason: "busy" });
      const elsewhere = { at: "computer", computerId: MAC, workspaceId: "ws", chatId: "another" } as const;
      expect((await host.hand(host.handover({ startedBy: { accountId: senderId, name: null, chat: elsewhere } }))).state).toBe("ask");
      expect((await host.hand(host.handover({ to: host.toChat(chats[0]!) }))).state).toBe("ask");
      await host.run(request("AGENT_PROMPT", host.destination, { chatId: chats[0], prompt: "I take over" }));
      expect((await host.hand(host.handover())).state).toBe("ask");
    });

    it("keeps with each turn how often its work was handed on, over other work and a person's word", async () => {
      const host = await handing(), record = new HostHandovers(host.db), of = (chat: string) => { const { turnId } = host.start.mock.calls.filter(([input]) => input.chatId === chat).at(-1)![0];
        return record.handOns(chat, host.db.prepare("SELECT operation_id FROM host_prompt_states WHERE turn_id = ?").pluck().get(turnId) as string, senderId, clock.now); };
      const { from } = host.handover(), first = (await host.begin(host.handover({ from: { ...from, depth: 1 }, handOns: 12, personAt: NOW - 60_000 }))).chatId!; await flush();
      expect(of(first)).toEqual({ depth: 2, handOns: 12, personAt: NOW - 60_000, beganIn: { at: "computer", computerId: MAC, workspaceId: "ws", chatId: "lead" } });
      // Its next work waits behind the first, so it joins that round.
      expect((await host.begin(host.handover({ to: host.toChat(first), handOns: 3, personAt: NOW - 60_000 }))).state).toBe("queued");
      host.port.provider.cancel(first, host.start.mock.calls.at(-1)![0].turnId); await flush();
      expect([host.start.mock.calls.length, of(first).handOns]).toEqual([2, 12]);
      clock.now += 5_000;
      expect(await host.run(request("AGENT_STEER", host.destination, { chatId: first, turnId: host.start.mock.calls.at(-1)![0].turnId, prompt: "I take over" }))).toMatchObject({ ok: true, result: { state: "steered" } });
      expect(of(first)).toEqual({ depth: 0, handOns: 0, personAt: NOW + 5_000, beganIn: null });
    });

    it("lets no more than eight begin, also when twelve yeses arrive at the same moment", async () => {
      const host = await handing(), works = Array.from({ length: 12 }, () => host.handover());
      for (const work of works) expect((await host.hand(work)).state).toBe("ask");
      const answers = await Promise.all(works.map(work => host.hand(work, true)));
      expect([answers.filter(answer => answer.chatId).length, answers.filter(answer => answer.reason === "busy").length]).toEqual([8, 4]);
    });

    it("takes no chat that somebody made otherwise for the new one, though it has the number", async () => {
      const host = await handing(), work = host.handover({ handoverId: host.chatId });
      for (const agreed of [false, true]) expect((await host.hand(work, agreed)).state).toBe("failed");
      await flush();
      expect(host.start).not.toHaveBeenCalled();
    });

    it("says that an agent isn't there before the person is asked, and makes no chat for it", async () => {
      const host = await handing(), agentAvailable = vi.fn(async (_chat: string, provider?: string) => provider !== "codex");
      Object.assign(host.port, { agentAvailable });
      const { to } = host.handover(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      const work = host.handover({ to: { ...to, provider: "codex" } });
      for (const agreed of [false, true]) expect(await host.hand(work, agreed)).toEqual({ state: "refused", reason: "not-possible" });
      expect(await host.port.chatWorkspace(work.handoverId)).toBeNull();
      expect((await host.hand(host.handover())).state).toBe("ask");
    });

    it("refuses a model that isn't there before the person is asked, and at their yes when it has gone since", async () => {
      const host = await handing(), models = ["claude-opus"], { to } = host.handover();
      Object.assign(host.port, { modelThere: async (provider: string, modelId: string) => provider === "claude" ? agentModelThere(modelId, models) : null });
      if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      const work = (model: string | null) => host.handover({ to: { ...to, model } }), no = { state: "refused", reason: "not-possible" };
      const short = work("opus"), going = work("claude-opus");
      for (const agreed of [false, true]) expect(await host.hand(short, agreed)).toEqual(no);
      expect([await host.hand(work(null)), await host.hand(going)]).toEqual([{ state: "ask" }, { state: "ask" }]);
      models.pop();
      expect(await host.hand(going, true)).toEqual(no);
      // Also where nobody is asked.
      await choose(host, always);
      expect([await host.hand(work("claude-opus")), (await host.hand(work(null))).state]).toEqual([no, "started"]);
      expect([await host.port.chatWorkspace(short.handoverId), await host.port.chatWorkspace(going.handoverId)]).toEqual([null, null]);
    });

    it("begins with the effort that was named for its model, keeps it for the chat, and refuses one that the model doesn't have", async () => {
      const host = await handing(), efforts = ["low", "high"], { to } = host.handover(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      Object.assign(host.port, { modelThere: async (_provider: string, modelId: string, effort?: string) => modelId === "claude-opus" && (!effort || efforts.includes(effort)) ? modelId : null });
      const work = (model: string | null, effort: string) => host.handover({ to: { ...to, model, effort } }), no = { state: "refused", reason: "not-possible" };
      for (const other of [work("claude-opus", "max"), work(null, "high")]) for (const agreed of [false, true]) expect(await host.hand(other, agreed)).toEqual(no);
      const made = vi.spyOn(host.port, "upsertChatIfOwnedOrAbsent"), choice = { modeId: expect.any(String), modelId: "claude-opus", effort: "high" };
      await host.begin(work("claude-opus", "high")); await flush();
      expect([made.mock.calls.map(([, chat]) => (chat as { choice?: object }).choice), host.start.mock.calls.map(([input]) => (input as { choice?: object }).choice)]).toEqual([[choice], [choice]]);
      // Gone between the question and the yes.
      const going = work("claude-opus", "low"); expect(await host.hand(going)).toEqual({ state: "ask" });
      efforts.shift(); expect(await host.hand(going, true)).toEqual(no);
    });

    it("lets work begin only on the model of the chat that was made for it, and leaves a person's messages and chats as they are", async () => {
      const host = await handing(), { to } = host.handover(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      const end = async () => { const { chatId, turnId } = host.start.mock.calls.at(-1)![0]; host.port.provider.cancel(chatId, turnId); await flush(); };
      const { chatId } = await host.begin(host.handover({ to: { ...to, model: "claude-opus" } })); await flush(); await end();
      await host.begin(host.handover({ to: host.toChat(chatId!), handOns: 2, text: "Second" })); await flush(); await end();
      await host.run(request("AGENT_PROMPT", host.destination, { chatId, prompt: "My own" })); await flush(); await end();
      await host.begin(host.handover({ to: host.toChat(host.chatId), text: "Into their chat" })); await flush();
      expect(host.start.mock.calls.map(([input]) => [input.prompt.split("\n").at(-1), (input as { exactModel?: boolean }).exactModel]))
        .toEqual([["Run the benchmarks", true], ["Second", true], ["My own", false], ["Into their chat", false]]);
    });

    it("runs its own ID of a model that was named with the mark for a long context", async () => {
      const host = await handing(), { to } = host.handover(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      Object.assign(host.port, { modelThere: async (_provider: string, modelId: string) => agentModelThere(modelId, ["claude-opus"]) });
      const work = host.handover({ to: { ...to, model: "claude-opus[1m]", effort: "high" } });
      expect(await host.hand(work)).toEqual({ state: "ask" });
      expect((await host.hand(work, true)).state).toBe("started"); await flush();
      expect(host.start.mock.calls.at(-1)![0]).toMatchObject({ choice: { modelId: "claude-opus", effort: "high" }, exactModel: true });
    });

    it("holds to a Stop that comes while a yes is on its way", async () => {
      const host = await handing(), { chatId } = await host.begin(host.handover());
      const next = host.handover({ to: host.toChat(chatId!), handOns: 2, text: "After the stop" });
      expect((await host.hand(next)).state).toBe("ask");
      let go = () => {};
      Object.assign(host.port, { agentAvailable: () => new Promise<boolean>(done => { go = () => done(true); }) });
      const yes = host.hand(next, true); await flush();
      await host.run(request("AGENT_CANCEL", host.destination, { chatId, turnId: host.start.mock.calls.at(-1)![0].turnId }));
      go();
      expect(await yes).toEqual({ state: "refused", reason: "stopped-by-person" });
      await flush();
      expect(host.prompts().join()).not.toContain("After the stop");
    });

    it("refuses work for a chat with an unknown saved mode even after confirmation", async () => {
      const host = await handing();
      Object.assign(host.port, { chatProvider: () => "opencode", chatChoice: () => ({ modeId: "future", modelId: null }) });
      const work = host.handover({ to: host.toChat(host.chatId) });
      expect(await host.hand(work, true)).toEqual({ state: "refused", reason: "not-possible" });
      expect(host.start).not.toHaveBeenCalled();
    });

    it("keeps the mode, the model and its settings that a chat has for the next work it is handed", async () => {
      const host = await handing(), saved = new Map<string, HostPromptChoice>(), upsert = host.port.upsertChatIfOwnedOrAbsent.bind(host.port);
      Object.assign(host.port, { chatChoice: (id: string) => saved.get(id) ?? { modeId: null, modelId: null },
        upsertChatIfOwnedOrAbsent: (native: string, chat: { chatId: string; choice?: HostPromptChoice }) => { if (chat.choice) saved.set(chat.chatId, chat.choice); return upsert(native, chat); } });
      const { to } = host.handover(); if (to.kind !== "new-chat") throw new Error("Expected a new chat");
      const { chatId } = await host.begin(host.handover({ to: { ...to, model: "claude-opus", mode: "plan" } })); await flush();
      host.port.provider.cancel(chatId!, host.start.mock.calls.at(-1)![0].turnId); await flush();
      saved.set(chatId!, { ...saved.get(chatId!)!, effort: "high", speed: "fast" });
      await host.begin(host.handover({ to: host.toChat(chatId!), handOns: 2, text: "Second" })); await flush();
      expect(host.start.mock.calls.map(([input]) => [input.prompt.split("\n").at(-1), (input as { choice?: HostPromptChoice }).choice]))
        .toEqual([["Run the benchmarks", { modeId: "plan", modelId: "claude-opus" }], ["Second", { modeId: "plan", modelId: "claude-opus", effort: "high", speed: "fast" }]]);
    });

    it("leaves what waits for a person after a day away waiting, with its own work behind it", async () => {
      const host = await handing(), { chatId } = host;
      await host.run(host.send(me, "today")); await host.run(host.send(other, "old")); await flush();
      clock.now += 86_400_000;
      host.port.provider.cancel(chatId, host.start.mock.calls.at(-1)![0].turnId); await flush();
      host.start.mockClear();
      const work = host.handover({ to: host.toChat(chatId), personAt: clock.now });
      expect(await host.begin(work)).toMatchObject({ state: "queued" });
      await flush();
      expect(host.start).not.toHaveBeenCalled();
      expect(await queueOf(host)).toMatchObject({ paused: { reason: "away" }, waiting: [{ text: "old" }, { text: expect.stringContaining("Run the benchmarks") }] });
    });

    it("drops waiting work when the person's access ends before it starts", async () => {
      const host = await handing(), first = await host.begin(host.handover());
      const waiting = await host.begin(host.handover({ to: host.toChat(first.chatId!), handOns: 2, text: "Second" }));
      expect(waiting.state).toBe("queued");
      host.accounts.delete(ME);
      host.port.provider.cancel(first.chatId!, host.start.mock.calls.at(-1)![0].turnId);
      await flush();
      expect(host.prompts().join()).not.toContain("Second");
    });
  });

  it.each(["AGENT_COMPACT", "AGENT_STOP_BACKGROUND_TASK", "AGENT_BACKGROUND_TASK_OUTPUT"])(
    "uses Run agent for enrolled agent commands without an interactive terminal (%s)", async operation => {
      const host = await sharedChat();
      host.finish();
      await flush();
      const params = { chatId: host.chatId, turnId: host.turnId, ...(operation === "AGENT_COMPACT" ? {} : { taskId: "job" }) };
      const result = operation === "AGENT_COMPACT" ? { ...params, started: true } :
        operation === "AGENT_STOP_BACKGROUND_TASK" ? { ...params, stopped: true } : { ...params, output: "ok", totalBytes: 2, truncated: false };
      const command = vi.fn(async (_native, _id, _command, authorize) => authorize() ? result : null);
      Object.assign(host.port, { sessionCommand: command });
      const send = () => operation === "AGENT_BACKGROUND_TASK_OUTPUT"
        ? host.adapter.read(me, { principal: me, operation, destination: host.destination, params })
        : host.run(request(operation, host.destination, params));
      expect(await send()).toMatchObject({ ok: true, result });
      const member = host.directory.member;
      for (const missing of ["read", "edit", "terminal", "run-agent"]) {
        host.directory.member = (id, repo) => ({ ...member(id, repo)!, capabilities: COMMAND.filter(capability => capability !== missing) });
        expect((await send()).ok, missing).toBe(false);
      }
      expect(command).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])("starts the waiting message immediately after compaction, failure=%s", async failure => {
    const host = await sharedChat(undefined, false);
    host.finish();
    await flush();
    const gate = deferred();
    const params = { chatId: host.chatId, turnId: host.turnId };
    let compacting = false;
    Object.assign(host.port, { sessionCommand: async () => {
      compacting = true;
      await gate.promise;
      compacting = false;
      if (failure) throw new Error("interrupted");
      return { ...params, started: true };
    } });
    const compact = host.run(request("AGENT_COMPACT", host.destination, params));
    await flush();
    expect(compacting).toBe(true);
    host.start.mockResolvedValueOnce(false);
    await host.run(host.send(me, "after"));
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(false);
    gate.release();
    expect((await compact).ok).toBe(!failure);
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(true);
    expect(host.port.provider.invocations).toBe(2);
  });

  it("tells whoever shows the chat what its agent makes of Compact now, and begins what waits once it is over", async () => {
    const host = await sharedChat(undefined, false);
    host.finish();
    await flush();
    const params = { chatId: host.chatId, turnId: host.turnId }, moved = vi.spyOn(HostPromptQueue.prototype, "announce");
    onTestFinished(() => moved.mockRestore());
    let compaction: "running" | "done" = "running";
    Object.assign(host.port, { sessionCommand: async () => ({ ...params, started: true }),
      chatAgent: () => ({ commands: null, context: null, compact: null, compacting: compaction === "running", compaction }) });
    const says = () => host.adapter.onAgentEvent({ kind: "compaction", ...params });
    // Nobody asked for one here.
    says();
    expect(moved).not.toHaveBeenCalled();
    expect(await host.run(request("AGENT_COMPACT", host.destination, params))).toMatchObject({ ok: true });
    says();
    expect(moved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workspaceId: host.workspaceId, chatId: host.chatId }));
    const read = (more: object) => host.adapter.read(me, { principal: me, operation: "chats.agent", destination: host.destination, params: { chatId: host.chatId, ...more } });
    expect([await read({ includeCompaction: true }), await read({})]).toEqual([
      { ok: true, result: { commands: null, context: null, compact: null, compacting: true, compaction: "running" } },
      // An app from before knows no such word.
      { ok: true, result: { commands: null, context: null, compact: null, compacting: true } }]);
    host.start.mockResolvedValueOnce(false);
    await host.run(host.send(me, "after"));
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(false);
    compaction = "done";
    says();
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(true);
  });

  it.each([true, false])("holds a message sent before Stop that the host was still checking, enrolled=%s", async enrolled => {
    const host = await sharedChat(undefined, enrolled);
    const checking = deferred();
    Object.assign(host.port, { agentAvailable: () => checking.promise.then(() => true) });
    const next = host.run(host.send(me, "next"));
    await flush();
    expect(await host.stop(me, host.turnId)).toMatchObject({ ok: true, result: { cancelled: true } });
    await flush();
    checking.release();
    expect(await next).toMatchObject({ ok: true, result: { state: "queued", ahead: 0 } });
    await flush();
    expect(host.prompts()).toEqual(["first"]);
    const queue = await host.adapter.read(me, { principal: me, operation: "chats.queue", destination: host.destination, params: { chatId: host.chatId } });
    expect(queue).toMatchObject({ ok: true, result: { waiting: [{ text: "next" }], paused: { reason: "stopped" } } });
    expect(await host.run(request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId }))).toMatchObject({ ok: true, result: { resumed: true } });
    await flush();
    expect(host.prompts()).toEqual(["first", "next"]);
  });

  it.each([
    [true, "cancelled"], [false, "cancelled"], [true, "over"],
  ] as const)("holds a message that Stop overtook on its way here, enrolled=%s, its turn %s", async (enrolled, turn) => {
    const host = await sharedChat(undefined, enrolled);
    const late = host.send(me, "late");
    if (turn === "over") host.finish();
    await flush();
    const stop = request("AGENT_CANCEL", host.destination, { chatId: host.chatId, turnId: host.turnId, before: [late.input.operationId] });
    expect(await host.run(stop)).toMatchObject({ ok: true, result: { cancelled: turn === "cancelled" } });
    await flush();
    expect(await host.run(late)).toMatchObject({ ok: true, result: { state: "queued", ahead: 0 } });
    await flush();
    expect(host.prompts()).toEqual(["first"]);
    const queue = await host.adapter.read(me, { principal: me, operation: "chats.queue", destination: host.destination, params: { chatId: host.chatId } });
    expect(queue).toMatchObject({ ok: true, result: { waiting: [{ text: "late" }], paused: { reason: "stopped", by: { controllerId: me.controllerId } } } });
    expect(await host.run(request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId }))).toMatchObject({ ok: true, result: { resumed: true } });
    await flush();
    expect(host.prompts()).toEqual(["first", "late"]);
  });

  it("holds nobody else's message for a Stop that names it, and nothing once somebody goes on", async () => {
    const host = await sharedChat();
    const hers = host.send(other, "hers"), late = host.send(me, "late");
    await host.run(request("AGENT_CANCEL", host.destination, { chatId: host.chatId, turnId: host.turnId, before: [hers.input.operationId, late.input.operationId] }));
    await flush();
    const started = await host.run(hers) as { result: { state: string; turnId: string } };
    expect(started.result.state).toBe("started");
    expect(await host.run(late)).toMatchObject({ ok: true, result: { state: "queued" } });
    await flush();
    host.finish(started.result.turnId);
    await flush();
    expect(host.prompts()).toEqual(["first", "hers", "late"]);
  });

  it("goes on with a message sent after Stop, and then with one from before it", async () => {
    const host = await sharedChat();
    const checks = [deferred(), deferred()], waits = [...checks];
    Object.assign(host.port, { agentAvailable: () => waits.shift()!.promise.then(() => true) });
    const before = host.run(host.send(me, "before"));
    await flush();
    await host.stop(me, host.turnId);
    const after = host.run(host.send(me, "after"));
    await flush();
    checks[1]!.release();
    const started = await after as { result: { state: string; turnId: string } };
    expect(started.result.state).toBe("started");
    checks[0]!.release();
    expect(await before).toMatchObject({ ok: true, result: { state: "queued", ahead: 0 } });
    host.finish(started.result.turnId);
    await flush();
    expect(host.prompts()).toEqual(["first", "after", "before"]);
  });

  it.each([true, false])("pauses before Stop and keeps follow-ups behind the stopper's send, enrolled=%s", async enrolled => {
    const host = await sharedChat(undefined, enrolled);
    const next = host.send(other, "next");
    const pending = host.run(next);
    await flush();
    expect(await host.stop(me, host.turnId)).toMatchObject({ ok: true, result: { cancelled: true } });
    await flush();
    expect(host.prompts()).toEqual(["first"]);
    expect(await pending).toMatchObject({ ok: true, result: { state: "queued" } });
    expect(await host.adapter.status(other, next.input, next.params)).toMatchObject({ ok: true, result: { state: "queued" } });
    const takeover = await startTurn(host, host.workspaceId, host.chatId, enrolled ? second : me);
    host.finish(takeover);
    await flush();
    expect(host.prompts()).toEqual(["first", "go", "next"]);
  });

  it("queues the third chat where two may be open, both waiting for an answer, and starts it when either ends", async () => {
    vi.mocked(hostTurnLimits).mockReturnValueOnce({ running: 2, open: 2 });
    const host = await sharedChat();
    const next = await createChat(host, host.workspaceId), third = await createChat(host, host.workspaceId);
    const secondTurn = await startTurn(host, host.workspaceId, next);
    await flush();
    const send = request("AGENT_PROMPT", host.destination, { chatId: third, prompt: "third" });
    expect(await host.run(send)).toMatchObject({ ok: true, result: { state: "queued", ahead: 0 } });
    await flush();
    expect(host.port.provider.running(third)).toBe(false);
    expect(host.port.provider.cancel(next, secondTurn)).toBe(true);
    await flush();
    expect(host.port.provider.running(third)).toBe(true);
  });

  it("resumes a paused backlog when a place comes free", async () => {
    vi.mocked(hostTurnLimits).mockReturnValueOnce({ running: 2, open: 2 });
    const host = await sharedChat();
    for (const text of ["one","two","three"]) await host.run(host.send(me,text));
    await host.stop(me,host.turnId);
    await flush();
    const one = await createChat(host,host.workspaceId);
    const first = await startTurn(host,host.workspaceId,one);
    await startTurn(host,host.workspaceId,await createChat(host,host.workspaceId));
    await flush();
    await host.run(request("AGENT_RESUME_QUEUE",host.destination,{ chatId: host.chatId }));
    await flush();
    expect((await queueOf(host)).waiting.map(m => m.text)).toEqual(["one","two","three"]);
    expect(host.port.provider.cancel(one, first)).toBe(true);
    await flush();
    expect((await queueOf(host)).waiting.map(m => m.text)).toEqual(["two","three"]);
  });

  it("retains all three waiting messages when the checkout disappears for 1.5 seconds", async () => {
    const host = await sharedChat();
    const backlog = ["one","two","three"].map(text => host.send(me,text));
    for (const op of backlog) await host.run(op);
    host.port.retired.add("web");
    host.finish();
    await flush();
    clock.now += 1500;
    host.port.retired.delete("web");
    expect((await queueOf(host)).waiting.map(m => m.text)).toEqual(["one","two","three"]);
    await host.adapter.expirePending();
    await flush();
    expect(host.prompts()).toEqual(["first","one"]);
  });

  it("keeps a promotion queued until dispatch, across host shutdown during the checkout check", async () => {
    const host = await sharedChat();
    const waiting = host.send(me,"survives");
    await host.run(waiting);
    const gate = deferred();
    host.port.beforeStart = () => gate.promise;
    host.finish();
    await flush();
    const store = new SqlitePromptStore(host.db);
    expect.soft(store.status(waiting.input.operationId)?.state).toBe("queued");
    host.adapter.stopQueuedTurns();
    gate.release();
    await flush();
    expect.soft(host.port.provider.invocations).toBe(1);
    expect.soft(store.load()[0]?.waiting.map(m => m.prompt)).toEqual(["survives"]);
    const port = new FakePort(event => host.sink.adapter?.onAgentEvent(event));
    port.workspaces = host.port.workspaces;
    port.chats = host.port.chats;
    host.db.close();
    const again = setup(host.grants, { dir: host.dir, port, sink: host.sink }, undefined, host.directory, undefined, true);
    await flush();
    expect(port.provider.invocations).toBe(1);
    expect(again.transcript.window({ workspaceId: host.workspaceId, bindingGeneration: 1, chatId: host.chatId }).entries
      .filter(e => e.kind === "user" && e.text === "survives")).toHaveLength(1);
  });

  it("retains an already waiting prompt without repeating announcements during provider outages", async () => {
    const host = await sharedChat();
    const waiting = host.send(me,"already waiting");
    await host.run(waiting);
    host.start.mockResolvedValue(false);
    host.finish();
    for (let check = 0; check < 3; check++) {
      await flush();
      await host.adapter.expirePending();
    }
    await flush();
    expect(host.events.filter(({ event }) => event.kind === "message" && event.operationId === waiting.input.operationId)).toHaveLength(1);
    expect((await queueOf(host)).waiting.map(m => m.text)).toEqual(["already waiting"]);
    host.start.mockRestore();
    await host.adapter.expirePending();
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(true);
  });

  it.each(["device","directory","trust"] as const)("checks %s again on approval without requiring an interactive shell", async lost => {
    const host = await sharedChat();
    const command = (host.start.mock.calls[0]![0] as Parameters<HostEnginePort["startTurn"]>[0]).mayRunCommand!;
    expect(command()).toBe(true);
    const member = host.directory.member;
    if (lost === "device") host.grants[ME] = grantFor(ME, { web: COMMAND.filter(name => name !== "terminal") });
    if (lost === "directory") host.directory.member = (id, repo) => ({ ...member(id, repo)!, capabilities: COMMAND.filter(name => name !== "terminal") });
    if (lost === "trust") {
      const facts = host.directory.launchFacts;
      host.directory.launchFacts = (...args) => ({ ...facts(...args), person: { trusted: false, fullTerminal: false } });
    }
    expect(command()).toBe(false);
    const answer = vi.spyOn(host.port, "answer");
    expect((await host.answer(me,"permission")).ok).toBe(false);
    expect(answer).not.toHaveBeenCalled();
  });

  it("requires the directory's Terminal permission even with an older wider pairing", async () => {
    const host = await sharedChat();
    const member = host.directory.member;
    host.directory.member = (id, repo) => ({ ...member(id, repo)!, capabilities: COMMAND.filter(name => name !== "terminal") });
    expect(await host.run(host.send(me, "not allowed"))).toMatchObject({ ok: false, reason: "capability-not-granted" });
  });

  it("retries a refused Stop", async () => {
    const host = await sharedChat();
    vi.spyOn(host.port,"cancelTurn").mockResolvedValueOnce({ cancelled: false });
    expect(await host.stop(me,host.turnId)).toMatchObject({ result: { cancelled: false } });
    expect(await host.stop(me,host.turnId)).toMatchObject({ result: { cancelled: true } });
    expect(host.port.provider.running(host.chatId)).toBe(false);
  });

  it("still expires permission requests when the host heartbeat cannot be persisted", async () => {
    const host = await sharedChat();
    host.db.exec("CREATE TRIGGER full BEFORE UPDATE ON host_running BEGIN SELECT RAISE(ABORT,'full'); END");
    clock.now += 24*60*60_000;
    expect(await host.adapter.expirePending()).toBe(1);
    expect(host.port.provider.running(host.chatId)).toBe(false);
  });

  it("keeps mode and model fixed while waiting and ignores a caller-supplied identity", async () => {
    const host = await sharedChat();
    const params = { chatId: host.chatId, prompt: "next", modeId: "plan", modelId: "model-a" };
    const spoof = request("AGENT_PROMPT", host.destination, { ...params, sender: { accountId: ownerId } });
    expect(await host.run(spoof)).toEqual({ ok: false, reason: "invalid-params", started: false });
    const next = request("AGENT_PROMPT", host.destination, params, other);
    expect(await host.run(next)).toMatchObject({ ok: true, result: { state: "queued" } });
    host.finish();
    await flush();
    expect(host.start.mock.calls[1]![0]).toMatchObject({ choice: { modeId: "plan", modelId: "model-a" } });
  });

  it("sends a message with the effort and speed it names, else with the chat's own for the chat's own model", async () => {
    const host = await sharedChat(), saved: HostPromptChoice = { modeId: "plan", modelId: "model-a", effort: "high", speed: "ultrafast" };
    Object.assign(host.port, { chatChoice: () => ({ ...saved }), chatProvider: () => "claude" });
    const own = { modeId: "plan", modelId: "model-a" };
    const cases: [object, HostPromptChoice][] = [
      // As an app sends it that knows neither.
      [{}, saved], [{ modelId: "model-a" }, saved], [{ modelId: "model-b" }, { ...own, modelId: "model-b" } as HostPromptChoice], [{ modelId: null }, { ...own, modelId: null } as HostPromptChoice],
      [{ effort: "low" }, { ...saved, effort: "low" }], [{ effort: null }, { ...own, speed: "ultrafast" } as HostPromptChoice], [{ speed: "off" }, { ...own, effort: "high" } as HostPromptChoice],
      [{ modelId: "model-b", effort: "low", speed: "fast" }, { modeId: "plan", modelId: "model-b", effort: "low", speed: "fast" }],
    ];
    for (const [at, [ask]] of cases.entries()) {
      const params = { chatId: host.chatId, prompt: `message ${at}`, ...ask };
      expect(await host.run(request("AGENT_PROMPT", host.destination, params, other)), JSON.stringify(ask)).toMatchObject({ ok: true, result: { state: "queued" } });
    }
    // What is chosen for the chat meanwhile is for messages sent after it.
    Object.assign(saved, { effort: "medium", speed: "fast" });
    const expected = cases.map(([, choice]) => choice === saved ? { ...own, effort: "high", speed: "ultrafast" } : choice);
    for (const [at, choice] of expected.entries()) {
      host.port.provider.cancel(host.chatId, host.start.mock.calls.at(-1)![0].turnId);
      await flush();
      const started = host.start.mock.calls.at(-1)![0] as { prompt: string; choice?: HostPromptChoice };
      expect([started.prompt, started.choice]).toEqual([`message ${at}`, choice]);
    }
    for (const bad of [{ effort: "very high" }, { speed: "slow" }, { speed: null }])
      expect(await host.run(request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "no", ...bad }, other))).toEqual({ ok: false, reason: "invalid-params", started: false });
  });

  it("honors Stop between the saved acknowledgement and provider launch", async () => {
    const host = await sharedChat();
    host.finish();
    await flush();
    const gate = deferred();
    host.port.beforeStart = () => gate.promise;
    const send = host.send(me, "cancel before launch");
    const result = await host.run(send);
    if (!result.ok) throw new Error(result.reason);
    const { turnId } = result.result as { turnId: string };
    await flush();
    expect(host.port.provider.invocations).toBe(1);
    expect(host.prompts()).toEqual(["first", "cancel before launch"]);
    const stopped = await host.stop(other, turnId);
    gate.release();
    await flush();
    expect.soft(stopped).toMatchObject({ ok: true, result: { cancelled: true } });
    expect(host.port.provider.invocations).toBe(1);
  });

  it("refuses receipt replay after the device changes account", async () => {
    const host = await sharedChat();
    host.accounts.set(ME, uuid(12));
    expect(await host.run(host.first)).toMatchObject({ ok: false, reason: "identity-changed" });
  });

  it("never reports a lost steer acknowledgement as safe to queue again", async () => {
    const host = await sharedChat();
    host.port.steerTurn.mockRejectedValueOnce(new Error("lost"));
    expect(await host.steer(me, host.turnId)).toMatchObject({ ok: true, result: { state: "interrupted" } });
    host.finish();
    await flush();
    expect(host.prompts()).toEqual(["first"]);
  });

  it("refuses steer and explicit prompt choices when the host lacks queue storage", async () => {
    const host = setup();
    const workspaceId = await createWorkspace(host);
    const chatId = await createChat(host, workspaceId);
    const prompt = { chatId, prompt: "first" };
    for (const op of [
      request("AGENT_PROMPT", ws(workspaceId), { ...prompt, modeId: "plan" }),
      request("AGENT_STEER", ws(workspaceId), { ...prompt, turnId: randomUUID() }),
    ]) {
      expect(await host.adapter.operate(me, op.input, op.params)).toEqual({ ok: false, reason: "not-available" });
      expect(host.ledger.get(op.input.operationId)).toBeUndefined();
    }
    expect(host.port.provider.invocations).toBe(0);
  });

  const queueOf = async (host: Awaited<ReturnType<typeof sharedChat>>, principal = me) => {
    const reply = await host.adapter.read(principal, { principal, operation: "chats.queue", destination: host.destination, params: { chatId: host.chatId } });
    if (!reply.ok) throw new Error(reply.reason);
    return RemoteChatQueueSchema.parse(reply.result);
  };

  it("tells a chat's mode and model only to an app that asks, and has every device read them again after a change", async () => {
    const host = await sharedChat();
    const saved: HostPromptChoice = { modeId: null, modelId: null };
    const ask = async (params: object) => {
      const reply = await host.adapter.read(other, { principal: other, operation: "chats.queue", destination: host.destination, params: { chatId: host.chatId, ...params } });
      return reply.ok ? RemoteChatQueueSchema.parse(reply.result).choice : reply.reason;
    };
    Object.assign(host.port, { chatChoice: () => ({ ...saved }) });
    expect(await ask({ includeChoice: true })).toBeUndefined();
    Object.assign(host.port, {
      chatProvider: () => "claude",
      setChatMode: async (_native: string, _chat: string, modeId: string) => { saved.modeId = modeId; return "saved" as const; },
    });
    expect(await ask({ includeChoice: true })).toEqual({ modeId: null, modelId: null });
    expect(await ask({})).toBeUndefined();
    expect(await ask({ includeChoice: false })).toBe("invalid-params");
    const told = () => host.events.filter(({ event }) => event.kind === "queue").length;
    const before = told();
    expect(await host.run(request("AGENT_SET_MODE", host.destination, { chatId: host.chatId, modeId: "plan" }))).toMatchObject({ ok: true });
    expect(told()).toBe(before + 1);
    expect(await ask({ includeChoice: true })).toEqual({ modeId: "plan", modelId: null });
    // An app that doesn't ask for them can't read them.
    Object.assign(saved, { modelId: "claude-opus", effort: "high", speed: "fast" });
    expect(await ask({ includeChoice: true })).toEqual({ modeId: "plan", modelId: "claude-opus" });
    expect(await ask({ includeChoice: true, includeEffort: true })).toEqual({ modeId: "plan", modelId: "claude-opus", effort: "high", speed: "fast" });
    expect(await ask({ includeEffort: true })).toBeUndefined();
    await host.run(host.send(other, "waiting"));
    await host.stop(me, host.turnId);
    await host.run(request("AGENT_SET_MODE", host.destination, { chatId: host.chatId, modeId: "default" }));
    expect(host.events.flatMap(({ event }) => event.kind === "queue" ? [event.paused?.reason ?? null] : []).slice(-2)).toEqual(["stopped", "stopped"]);
  });

  it("returns the named Stop and bounded queue in order and announces pause and resume", async () => {
    const host = await sharedChat();
    host.db.prepare("INSERT INTO host_people VALUES (?, ?)").run(senderId, "First");
    host.db.prepare("INSERT INTO host_people VALUES (?, ?)").run(ownerId, "Second");
    const text = "x".repeat(2047) + "😀";
    const waiting = host.send(other, text);
    await host.run(waiting);
    await host.run(host.send(second, "short"));
    await host.stop(me, host.turnId);
    const stopped = { reason: "stopped", by: { name: "First", accountId: senderId, controllerId: ME } };
    const queue = await queueOf(host, other);
    expect(queue.paused).toEqual(stopped);
    expect(queue.waiting).toMatchObject([
      { text: "x".repeat(2047), cut: true, sender: { name: "Second", operationId: waiting.input.operationId } },
      { text: "short", cut: false, sender: { name: "First", controllerId: second.controllerId } },
    ]);
    host.db.prepare("UPDATE host_people SET name = ? WHERE account_id = ?").run("Renamed", ownerId);
    expect((await queueOf(host)).waiting[0]!.sender.name).toBe("Renamed");
    await host.run(request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId }, other));
    const changes = host.events.flatMap(({ event }) => event.kind === "queue" ? [RemoteQueueEventSchema.parse(event).paused] : []);
    expect(changes).toEqual([stopped, null]);
    for (const { event } of host.events) if (event.kind === "message") RemoteMessageEventSchema.parse(event);
    const entry = host.transcript.window({ workspaceId: host.workspaceId, bindingGeneration: 1, chatId: host.chatId }).entries[0];
    expect(entry).toMatchObject({ sender: { name: "First" } });
  });

  it("keeps prompts private on an unrelated chat and after loss of workspace access", async () => {
    const host = await sharedChat();
    const read = (chatId: string) => host.adapter.read(other, { principal: other, operation: "chats.queue", destination: host.destination, params: { chatId } });
    expect(await read(randomUUID())).toMatchObject({ ok: false, reason: "invalid-request" });
    host.accounts.delete(OTHER);
    expect(await read(host.chatId)).toEqual({ ok: false, reason: "unknown-workspace" });
  });

  it("records one machine payer per started turn before launch, never for a waiting prompt or steer", async () => {
    const host = await sharedChat();
    const rows = () => host.db.prepare("SELECT * FROM host_turn_payers ORDER BY turn_id").all();
    const payer = { source: "machine", payer_id: null, revision: null, provider: "fixture" };
    expect(rows()).toEqual([{ turn_id: host.turnId, ...payer }]);
    await host.steer(second, host.turnId);
    const queued = host.send(other, "next");
    await host.run(queued);
    await host.run(queued);
    expect(rows()).toHaveLength(1);
    let countAtStart = 0;
    const launch = host.port.provider.start.bind(host.port.provider);
    vi.spyOn(host.port.provider, "start").mockImplementation(input => { countAtStart = rows().length; launch(input); });
    host.finish();
    await flush();
    expect(countAtStart).toBe(2);
    expect(rows()).toContainEqual({ turn_id: host.start.mock.calls[1]![0].turnId, ...payer });
  });

  it.each(["wake", "restart"])("pauses old messages on %s even if completion arrives before the timer", async mode => {
    const host = await sharedChat();
    await host.run(host.send(other, "old"));
    clock.now += 86_400_000;
    if (mode === "restart") {
      host.db.close();
      const port = new FakePort(event => host.sink.adapter?.onAgentEvent(event));
      port.workspaces = host.port.workspaces;
      port.chats = host.port.chats;
      Object.assign(host, setup(host.grants, { dir: host.dir, port, sink: host.sink }, undefined, host.directory, undefined, true));
    } else {
      host.finish();
    }
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(false);
    expect(await queueOf(host)).toMatchObject({ paused: { reason: "away" }, waiting: [{ text: "old" }] });
    expect(host.events.some(({ event }) => event.kind === "queue" && event.paused?.reason === "away")).toBe(true);
    const resume = request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId }, other);
    expect(await host.adapter.operate(other, resume.input, resume.params)).toMatchObject({ ok: true, result: { resumed: true } });
    await flush();
    expect(host.port.provider.running(host.chatId)).toBe(true);
  });

  it("records activity at most every five minutes and preserves a person's Stop across sleep", async () => {
    const host = await sharedChat();
    await host.run(host.send(other, "next"));
    await host.stop(me, host.turnId);
    const last = () => host.db.prepare("SELECT at FROM host_running").get();
    expect(last()).toEqual({ at: NOW });
    clock.now += 299_999;
    await host.adapter.expirePending();
    expect(last()).toEqual({ at: NOW });
    clock.now++;
    await host.adapter.expirePending();
    expect(last()).toEqual({ at: clock.now });
    clock.now += 86_400_001;
    await host.adapter.expirePending();
    expect((await queueOf(host)).paused).toMatchObject({ reason: "stopped" });
  });

  it("keeps transfer credentials and delivery signatures out of receipts, diagnostics and transcripts, including on retry", async () => {
    const device = generateDeviceKey().signer;
    const secret = randomUUID();
    const ask = vi.fn(async () => Buffer.from(JSON.stringify({ state: "token", token: secret, expiresInMs: 60_000 })));
    const github = new HostGithubAccess({ signer: generateDeviceKey().signer, deviceKey: () => device.publicKey,
      project: () => "test/web", ask });
    const host = await sharedChat(undefined, true, github);
    const capabilities: RemoteGrant["repositories"][string] = [...ALL, "push-publish"];
    host.grants[ME] = grantFor(ME, { web: capabilities });
    const original = host.directory.member;
    host.directory.member = (id, repository) => {
      const member = original(id, repository);
      return member && { ...member, capabilities };
    };
    let seen = false;
    const changeCheckout: NonNullable<HostEnginePort["changeCheckout"]> = async (_, __, ___, current, scope) => {
      const target = scope?.publishing?.target;
      seen = current() && target?.kind === "github" && target.token.toString() === secret;
      throw new Error(secret);
    };
    Object.assign(host.port, { changeCheckout });
    const project = "test/web";
    const { input } = request("git.fetch", host.destination, { project });
    const payload = JSON.stringify({ format: 1, hostId: HOST, profileId: PROFILE, operationId: input.operationId, use: "fetch", project, at: NOW });
    const signature = device.sign(remoteGithubSigned("intent", payload));
    const params = { project, intent: { signature, deviceKey: device.publicKey, payload } };
    const first = await host.adapter.operate(me, input, params);
    // An error of the host's own that nothing names: not GitHub's fault.
    expect(first).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    expect(seen).toBe(true);
    const status = await host.adapter.status(me, input, { project });
    expect(status).toMatchObject({ ok: true, result: { state: "failed" } });
    const retry = await host.adapter.operate(me, input, params);
    expect(retry).toMatchObject({ ok: false, error: { code: "host-operation-failed" } });
    expect(ask).toHaveBeenCalledTimes(1);
    const saved = host.db.serialize();
    const shown = JSON.stringify([first, status, retry, host.events, host.diagnostics]);
    expect([secret, signature, payload].some(value => shown.includes(value) || saved.includes(value))).toBe(false);
  });

  it("names the branch that a workspace goes on with beside a push, and not beside a Pull, which Zeros would refuse", async () => {
    const device = generateDeviceKey().signer, project = "test/web";
    const ask = vi.fn(async (_signed: { payload: string }) => Buffer.from(JSON.stringify({ state: "token", token: randomUUID(), expiresInMs: 60_000 })));
    const github = new HostGithubAccess({ signer: generateDeviceKey().signer, deviceKey: () => device.publicKey, project: () => project, ask });
    const host = await sharedChat(undefined, true, github), member = host.directory.member, capabilities: RemoteGrant["repositories"][string] = [...ALL, "push-publish"];
    host.grants[ME] = grantFor(ME, { web: capabilities });
    host.directory.member = (id, repository) => ({ ...member(id, repository)!, capabilities });
    Object.assign(host.directory, { machine: { kind: "personal", id: senderId } });
    const asked: unknown[] = [];
    Object.assign(host.port, { continuedBranch: async () => "ada/fix", changeCheckout: async (_: string, __: string, change: { operation: string }) => { asked.push(change.operation); return null; } });
    for (const [use, input] of [["push", { project, expectedHead: "a".repeat(40), expectedRemote: null }], ["fetch", { project }]] as const) {
      const { input: sent } = request(`git.${use}`, host.destination, input);
      const payload = JSON.stringify({ format: 1, hostId: HOST, profileId: PROFILE, operationId: sent.operationId, use, project, at: NOW });
      await host.adapter.operate(me, sent, { ...input, intent: { payload, deviceKey: device.publicKey, signature: device.sign(remoteGithubSigned("intent", payload)) } });
    }
    expect(asked).toEqual(["git.push", "git.fetch"]);
    expect(ask.mock.calls.map(([signed]) => JSON.parse(signed.payload).branch)).toEqual(["ada/fix", undefined]);
  });

  describe("an agent's pull request", () => {
    const project = "test/web", CAPABILITIES: RemoteGrant["repositories"][string] = [...COMMAND, "commit-local", "push-publish"];
    const facts = { head: "a".repeat(40), changes: "c".repeat(64), files: 4, base: "main", added: [] as string[], leftOut: [] as string[] };
    async function asked(change: { capabilities?: typeof CAPABILITIES; project?: string | null; facts?: object; sees?: () => boolean; personal?: boolean; base?: string;
      mode?: [provider: string, mode: string]; standing?: Partial<HostGithubStanding>; handed?: boolean; continues?: string } = {}) {
      const device = generateDeviceKey().signer, ended: unknown[] = [], pushes: (string | null)[] = [], branches: (string | undefined)[] = [];
      const state = { waits: true, github: "pull-request" as string, commit: { state: "committed", head: "b".repeat(40) } as object | null, remote: null as string | null, refuses: false,
        throws: null as Error | null };
      const ask = vi.fn(async ({ payload }: { payload: string }) => {
        const { intent, pullRequest } = JSON.parse(payload), { use } = JSON.parse(intent.payload);
        if (use !== "push" && state.github === "offline") throw new Error("offline");
        return Buffer.from(JSON.stringify(use === "push" ? { state: "token", token: randomUUID(), expiresInMs: 60_000 }
          : state.github === "pull-request" ? { state: "pull-request", number: 12, url: "https://github.com/test/web/pull/12", existing: !pullRequest } : { state: "refused", reason: state.github }));
      });
      const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => Response.json(init?.method ? { number: 12 } : [], { status: init?.method ? 201 : 200 }));
      const github = new HostGithubAccess({ signer: generateDeviceKey().signer, deviceKey: () => device.publicKey, project: () => change.project === undefined ? project : change.project, ask, fetcher: fetcher as typeof fetch });
      const host = await sharedChat(undefined, true, github), original = host.directory.member, capabilities = change.capabilities ?? CAPABILITIES;
      for (const id of [ME, OTHER]) host.grants[id] = grantFor(id, { web: capabilities }, { epoch: host.grants[id]!.epoch });
      host.directory.member = (id, repository) => { const member = original(id, repository); return member && { ...member, capabilities, git: { name: "Sender", githubUserId: "42", email: "sender@example.invalid" } }; };
      const commit = vi.fn(async (_native: string, _repository: string, _message: string, _seen: object, authorize: () => boolean) => authorize() ? state.commit : null);
      Object.assign(host.directory, { seesNewFiles: change.sees ?? (() => true), ...(change.personal && { machine: { kind: "personal", id: senderId } }) });
      if (change.standing) Object.assign(Reflect.get(host.adapter, "deps"), { standing: { projects: () => [project], access: async () => ({ state: "token", token: "ghu_standing", expiresAt: Date.now() + 60_000 }), ...change.standing },
        handovers: { byOperation: () => change.handed ? "handed" : undefined } });
      const tokens: string[] = [], continues: unknown[] = [], [provider, mode] = change.mode ?? ["claude", "default"];
      Object.assign(host.port, { chatProvider: () => provider, runningMode: () => mode, publishFacts: async () => ({ ...facts, ...change.facts }), publishWaits: () => state.waits, commitEverything: commit,
        publishedBranch: async (_native: string, _repository: string, id: string, publishes: string | null) => publishes ? "fix-login" : "zeros/" + id,
        ...(change.continues && { continuedBranch: async () => change.continues }),
        endPublish: (_id: string, outcome: unknown) => { ended.push(outcome); return true; },
        changeCheckout: async (_: string, __: string, { params }: { params: { branch?: string; expectedHead: string; expectedRemote: string | null } }, current: () => boolean, scope: { publishes?: string | null; continues?: string | null; publishing: { target: { token: Buffer } } }) => {
          if (!current()) return null;
          continues.push(scope.continues);
          tokens.push(scope.publishing.target.token.toString());
          pushes.push(params.expectedRemote);
          branches.push(params.branch, scope.publishes ?? undefined);
          if (state.throws) throw state.throws;
          const same = params.expectedRemote === state.remote && !state.refuses;
          return { project, branch: params.branch, sha: same ? params.expectedHead : state.remote, state: same ? "published" : "conflict" };
        } });
      host.adapter.onAgentEvent({ kind: "publish", turnId: host.turnId, providerRequestId: "call-1", ask: { title: "Fix the login", body: "Closes #7.\n\nWith tests.", draft: false, ...(change.base && { base: change.base }) } });
      await flush();
      const card = host.events.map(({ event }) => event).find(event => event.kind === "permission" && event.publish) as Extract<RemoteHostEvent, { kind: "permission" }> | undefined;
      const sign = (use: "push" | "pull-request", signed = card!.publish!.pullRequest, signer = device) => {
        const payload = JSON.stringify({ format: 1, hostId: HOST, profileId: PROFILE, operationId: randomUUID(), use, project, at: NOW, ...(use === "pull-request" && { pullRequest: pullRequestDigest(signed) }) });
        return { payload, deviceKey: signer.publicKey, signature: signer.sign(remoteGithubSigned("intent", payload)) };
      };
      const respond = async (response: object, principal = me) => {
        const result = await host.adapter.answer(principal, { principal, response, answer: { destination: { hostId: HOST, workspaceId: host.workspaceId }, turnId: host.turnId, kind: "permission", requestId: card!.requestId, resolverEpoch: 1 } });
        await flush();
        return result;
      };
      return { ...host, state, ended, pushes, branches, tokens, continues, commit, ask, fetcher, card, sign, respond, allow: () => respond({ decision: "allow", publish: { push: sign("push"), pullRequest: sign("pull-request") } }) };
    }

    it("shows its person what would be on GitHub, then commits, pushes and opens it with their word", async () => {
      const f = await asked(), pull = { head: "zeros/" + f.workspaceId, base: "main", title: "Fix the login", body: "Closes #7.\n\nWith tests.", draft: false };
      expect(f.card).toMatchObject({ publish: { project, pullRequest: pull, files: { committed: 4, added: { count: 0, names: [] }, leftOut: { count: 0, names: [] } } }, title: `Open pull request: Fix the login\nCommit 4 files and push to test/web\nInto main\nCloses #7.\nWith tests.` });
      expect([f.commit.mock.calls.length, f.ask.mock.calls.length]).toEqual([0, 0]);
      expect(await f.allow()).toEqual({ ok: true, result: { answered: true } });
      await vi.waitFor(() => expect(f.ended).toEqual([{ state: "opened", number: 12, url: "https://github.com/test/web/pull/12", existing: false }]));
      expect(f.commit.mock.calls[0]!.slice(2, 4)).toEqual(["Fix the login", facts]);
      expect([f.pushes, f.branches]).toEqual([[null], [pull.head, undefined]]);
      expect(JSON.parse(f.ask.mock.calls[1]![0].payload).pullRequest).toEqual(pull);
      expect(JSON.stringify([f.events, f.diagnostics])).not.toContain("signature");
    });

    it("opens it from the branch's own name on a person's own computer, and never into itself", async () => {
      const f = await asked({ personal: true });
      expect(f.card!.publish!.pullRequest.head).toBe("fix-login");
      await f.allow();
      await vi.waitFor(() => expect(f.ended).toMatchObject([{ state: "opened" }]));
      expect(f.branches).toEqual(["fix-login", project]);
      expect(JSON.parse(f.ask.mock.calls[1]![0].payload).pullRequest.head).toBe("fix-login");
      const same = await asked({ personal: true, base: "fix-login" });
      expect([same.card, same.ended]).toEqual([undefined, [{ state: "stopped", reason: "on-target" }]]);
    });

    it.each([[true, "without a card"], [false, "with a card"]] as const)("asks Zeros about the branch of GitHub's that a workspace goes on with, for each push (%s, %s)", async (free, _how) => {
      const access = vi.fn(async (_project: string, _rejected?: string, branch?: string | null) => branch === "main" ? { state: "refused" as const, reason: "default-branch" as const } : { state: "token" as const, token: "ghu_standing", expiresAt: Date.now() + 60_000 });
      const f = await asked({ personal: true, ...(free && { standing: { access }, mode: ["claude", "auto"] }), continues: "fix-login" });
      if (!free) await f.allow();
      await vi.waitFor(() => expect(f.ended).toMatchObject([{ state: "opened" }]));
      expect(f.continues).toEqual(["fix-login"]);
      if (free) expect(access.mock.calls.filter(call => call[2])).toEqual([[project, undefined, "fix-login"]]);
      else expect(f.ask.mock.calls.map(([signed]) => JSON.parse(signed.payload).branch)).toEqual(["fix-login", undefined]);
      if (!free) return;
      const late = await asked({ personal: true, standing: { access }, mode: ["claude", "auto"], continues: "main" });
      await vi.waitFor(() => expect(late.ended).toHaveLength(1));
      expect([late.ended, late.pushes]).toEqual([[{ state: "stopped", reason: "default-branch", done: "committed" }], []]);
    });

    it.each([["claude", "auto"], ["claude", "bypass"], ["codex", "auto-edit"], ["codex", "full-access"], ["opencode", "bypass"], ["antigravity", "bypass"], ["cursor", "auto"], ["cursor", "agent"]] as const)(
      "opens it without a card where %s in %s could with git and gh", async (...mode) => {
        const f = await asked({ personal: true, standing: {}, mode });
        await vi.waitFor(() => expect(f.ended).toEqual([{ state: "opened", number: 12, url: "https://github.com/test/web/pull/12", existing: false }]));
        expect([f.card, f.tokens, f.branches]).toEqual([undefined, ["ghu_standing"], ["fix-login", project]]);
        expect(f.commit.mock.calls[0]!.slice(2, 4)).toEqual(["Fix the login", facts]);
        // Nobody signed anything, so Zeros' server isn't asked for this one.
        expect(f.ask).not.toHaveBeenCalled();
        expect(JSON.parse(f.fetcher.mock.calls[1]![1]!.body as string)).toEqual({ head: "fix-login", base: "main", title: "Fix the login", body: "Closes #7.\n\nWith tests.", draft: false });
      });

    it.each([
      ["its chat asks", { mode: ["claude", "default"] }], ["its chat plans", { mode: ["claude", "plan"] }], ["only edits go without asking", { mode: ["claude", "accept-edits"] }],
      ["nobody knows the mode", { mode: ["claude", "newer"] }], ["another place handed the work over", { handed: true }],
      ["the computer is an organization's", { personal: false }],
      ["the repository has no access here", { standing: { projects: () => ["test/other"] } }], ["Zeros gives none now", { standing: { access: async () => ({ state: "refused", reason: "unavailable" }) } }],
    ] as const)("shows its card when %s", async (_, change) => {
      const f = await asked({ personal: true, standing: {}, mode: ["claude", "auto"], ...change } as Parameters<typeof asked>[0]);
      await vi.waitFor(() => expect(f.events.some(({ event }) => event.kind === "permission" && event.publish)).toBe(true));
      expect([f.ended, f.commit.mock.calls.length, f.tokens]).toEqual([[], 0, []]);
    });

    it.each([
      ["the agent's call is over", (f: { state: { waits: boolean } }) => { f.state.waits = false; }, []],
      ["the person lost the right to push", (f: Awaited<ReturnType<typeof asked>>) => { f.grants[ME] = grantFor(ME, { web: ALL }, { epoch: f.grants[ME]!.epoch }); }, []],
    ] as const)("goes no further without a card once %s", async (_, ends, tokens) => {
      let go!: () => void;
      const waits = new Promise<void>(resolve => { go = resolve; }), token = { state: "token" as const, token: "ghu_standing", expiresAt: Date.now() + 60_000 };
      const f = await asked({ personal: true, mode: ["claude", "auto"], standing: { access: async () => { await waits; return token; } } });
      ends(f);
      go();
      await vi.waitFor(() => expect(f.ended).toHaveLength(1));
      expect([f.tokens, f.fetcher.mock.calls.length, f.commit.mock.results.length]).toEqual([tokens, 0, 1]);
      expect(await f.commit.mock.results[0]!.value).toBeNull();
    });

    it.each([true, false])("asks nobody any more when the agent's call ended while Zeros was asked: %s", async over => {
      let go!: () => void;
      const waits = new Promise<void>(resolve => { go = resolve; });
      const f = await asked({ personal: true, mode: ["claude", "auto"], standing: { access: async () => { await waits; return { state: "refused", reason: "unavailable" }; } } });
      f.state.waits = !over;
      go();
      await flush();
      expect(f.events.filter(({ event }) => event.kind === "permission" && event.publish)).toHaveLength(over ? 0 : 1);
    });

    it("says how far it came without a card", async () => {
      let left = 2;
      const f = await asked({ personal: true, mode: ["claude", "auto"], standing: { access: async () => left-- > 0 ? { state: "token", token: "ghu_standing", expiresAt: Date.now() + 60_000 } : { state: "none" } } });
      await vi.waitFor(() => expect(f.ended).toEqual([{ state: "stopped", reason: "pull-request-unavailable", done: "pushed" }]));
      expect([f.tokens, f.fetcher.mock.calls.length]).toEqual([["ghu_standing"], 0]);
    });

    it("tells a session that its own git and gh reach GitHub too, only for a repository with an access", async () => {
      let offered!: (native: string) => unknown, works: string[] = [];
      const f = await asked({ personal: true, standing: { projects: () => works } }), turns = Reflect.get(f.adapter, "turns") as Map<string, { nativeWorkspaceId: string }>, native = turns.get(f.turnId)!.nativeWorkspaceId;
      Object.assign(f.port, { offerPublishing: (given: typeof offered) => { offered = given; } });
      Reflect.set(new HostAdapter(Reflect.get(f.adapter, "deps")), "turns", turns);
      expect(offered(native)).toBe(true);
      works = [project];
      expect([offered(native), offered("another")]).toEqual(["beside-git", true]);
      f.directory.machine = { kind: "organization", id: uuid(10) };
      expect(offered(native)).toBe(true);
    });

    it("pushes again onto a branch that was published before", async () => {
      const f = await asked();
      f.state.remote = "d".repeat(40);
      await f.allow();
      await vi.waitFor(() => expect(f.ended).toMatchObject([{ state: "opened" }]));
      expect(f.pushes).toEqual([null, "d".repeat(40)]);
    });

    it("keeps the request, and does nothing, without the word for exactly these words", async () => {
      const f = await asked(), pull = f.card!.publish!.pullRequest, push = f.sign("push"), pullRequest = f.sign("pull-request");
      const other = generateDeviceKey().signer;
      for (const publish of [undefined, { push, pullRequest: f.sign("pull-request", { ...pull, title: "Fix the log-in" }) }, { push, pullRequest: push }, { push: pullRequest, pullRequest },
        { push: f.sign("push", pull, other), pullRequest }]) expect(await f.respond({ decision: "allow", ...(publish && { publish }) })).toEqual({ ok: false, reason: "publish-refused" });
      expect([f.commit.mock.calls.length, f.ask.mock.calls.length, f.ended]).toEqual([0, 0, []]);
      expect(await f.allow()).toMatchObject({ ok: true });
    });

    it("lets only the turn's person press, and a no reaches the agent", async () => {
      const f = await asked();
      expect(await f.respond({ decision: "deny" }, other)).toMatchObject({ ok: false, reason: "not-turn-owner" });
      expect(f.ended).toEqual([]);
      expect(await f.respond({ decision: "deny" })).toMatchObject({ ok: true });
      expect([f.ended, f.commit.mock.calls.length]).toEqual([[{ state: "declined" }], 0]);
    });

    it.each([
      ["the workspace changed since", { commit: { state: "changed" } }, { state: "stopped", reason: "changed" }, 0],
      ["Git refuses the commit", { commit: { state: "commit-refused", why: "Git LFS." } }, { state: "stopped", reason: "commit-refused", why: "Git LFS." }, 0],
      ["GitHub has other commits", { remote: "e".repeat(40), refuses: true }, { state: "stopped", reason: "conflict", done: "committed" }, 1],
      ["GitHub has nothing to open", { github: "pull-request-empty" }, { state: "stopped", reason: "pull-request-empty", done: "pushed" }, 2],
      ["the person isn't connected any more", { github: "github-app-required" }, { state: "stopped", reason: "github-app-required", done: "pushed" }, 2],
      // As the host's port says it once the push began and its answer was lost: it may be on GitHub.
      ["the push's answer never came back", { throws: new CheckoutUncertain() }, { state: "stopped", reason: "push-unfinished" }, 1],
      ["this computer can't reach GitHub", { throws: new TransferStopped("github-unreachable", "connect", "no host") }, { state: "stopped", reason: "github-unreachable", done: "committed" }, 1],
      ["GitHub refuses the push itself", { throws: new TransferStopped("publish-refused", "push", "http 403", true) }, { state: "stopped", reason: "publish-refused", done: "committed" }, 1],
      ["something of this computer's own fails", { throws: new Error("x") }, { state: "stopped", reason: "host-failed", done: "committed" }, 1],
      ["Zeros can't be asked for the pull request", { github: "offline" }, { state: "stopped", reason: "pull-request-unavailable", done: "pushed" }, 2],
      ["the person may not open pull requests", { github: "not-allowed" }, { state: "stopped", reason: "capability-not-granted", done: "pushed" }, 2],
    ])("says why it stopped when %s", async (_, change, outcome, asks) => {
      const f = await asked();
      Object.assign(f.state, change);
      await f.allow();
      await vi.waitFor(() => expect(f.ended).toEqual([outcome]));
      expect(f.ask).toHaveBeenCalledTimes(asks);
    });

    it("sends new files only for someone who may see them, asked again before the commit", async () => {
      const added = ["src/a.ts", ".github/b.yml", "c", "d"];
      const refused = await asked({ facts: { added }, sees: () => false });
      expect([refused.card, refused.ended]).toEqual([undefined, [{ state: "stopped", reason: "untracked-files-not-granted" }]]);
      let sees = true;
      const f = await asked({ facts: { added, leftOut: [".env"] }, sees: () => sees });
      expect(f.card!.publish!.files).toEqual({ committed: 4, added: { count: 4, names: added.slice(0, 3) }, leftOut: { count: 1, names: [".env"] } });
      sees = false;
      await f.allow();
      await vi.waitFor(() => expect(f.ended).toEqual([{ state: "stopped", reason: "untracked-files-not-granted" }]));
      expect([f.pushes, f.ask.mock.calls.length]).toEqual([[], 0]);
      const own = await asked({ facts: { leftOut: [".env"] }, sees: () => false });
      await own.allow();
      await vi.waitFor(() => expect(own.ended).toMatchObject([{ state: "opened", leftOut: ".env" }]));
    });

    it("asks nobody while a merge isn't finished", async () => {
      const f = await asked({ facts: { blocked: "operation-in-progress" } });
      expect([f.card, f.ended]).toEqual([undefined, [{ state: "stopped", reason: "operation-in-progress" }]]);
    });

    it("goes no further once the person lost the right to push", async () => {
      const f = await asked();
      f.commit.mockImplementationOnce(async () => { f.grants[ME] = grantFor(ME, { web: ALL }, { epoch: f.grants[ME]!.epoch }); return f.state.commit; });
      await f.allow();
      await vi.waitFor(() => expect(f.ended).toHaveLength(1));
      expect([f.pushes, f.ask.mock.calls.length]).toEqual([[], 0]);
    });

    it.each([["may not push", { capabilities: ALL }, "capability-not-granted"], ["has no GitHub project here", { project: null }, "github-not-set"]] as const)(
      "asks nobody when the person %s", async (_, change, reason) => {
        const f = await asked(change);
        expect([f.card, f.ended]).toEqual([undefined, [{ state: "stopped", reason }]]);
      });

    it("tells the agent that nobody answered, and lets its turn go on", async () => {
      const f = await asked(), stopped = vi.spyOn(f.port, "cancelTurn");
      // The fixture's own request would end the turn when it runs out.
      f.events.filter(({ event }) => event.kind === "permission" && !event.publish).forEach(({ event }) => Reflect.get(f.adapter, "pending").delete((event as { requestId: string }).requestId));
      clock.now += 30 * 60_000;
      await f.adapter.expirePending();
      expect(f.ended).toEqual([{ state: "no-answer" }]);
      expect((await f.allow()).ok).toBe(false);
      expect([f.commit.mock.calls.length, stopped.mock.calls.length]).toEqual([0, 0]);
    });

    it("does nothing for an agent that gave up its call", async () => {
      const f = await asked();
      f.state.waits = false;
      expect(await f.allow()).toEqual({ ok: false, reason: "wrong-request" });
      expect(f.commit).not.toHaveBeenCalled();
    });
  });

  it("never uses a host launch credential for an unsigned push on an enrolled host", async () => {
    const host = await sharedChat();
    const capabilities: RemoteGrant["repositories"][string] = [...ALL, "push-publish"];
    host.grants[ME] = grantFor(ME, { web: capabilities });
    const member = host.directory.member;
    host.directory.member = (id, repo) => {
      const current = member(id, repo);
      return current && { ...current, capabilities, git: { name: "Sender", githubUserId: "42", email: "sender@example.invalid" } };
    };
    const changeCheckout = vi.fn();
    Object.assign(host.port, { publishingEnabled: true, changeCheckout });
    const push = request("git.push", host.destination, { project: "test/web", expectedHead: "a".repeat(40), expectedRemote: null });
    for (let attempt = 0; attempt < 2; attempt++)
      expect(await host.run(push)).toMatchObject({ ok: false, error: { code: "publish-refused" } });
    expect(changeCheckout).not.toHaveBeenCalled();
    expect(host.ledger.get(push.input.operationId)).toMatchObject({ state: "failed", outcome: { error: { code: "publish-refused" } } });
    const prompt = request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "read", signature: "invalid" });
    expect(await host.run(prompt)).toMatchObject({ ok: false, reason: "invalid-params" });
    expect(host.ledger.get(prompt.input.operationId)).toBeUndefined();
  });

  it.each(["stop", "end", "another Local turn"] as const)("queues behind Local and respects its first claim and Stop (%s)", async action => {
    const host = await sharedChat();
    host.finish();
    await flush();
    let busy = true;
    let notify!: (chatId: string, event: "stop" | "end" | "send") => void;
    const detach = vi.fn();
    const owner: NonNullable<HostEnginePort["macOwner"]> = {
      accountId: senderId, current: () => true, busy: () => busy,
      observe: listener => { notify = listener; return detach; },
    };
    Object.assign(host.port, { macOwner: owner });
    host.directory.machine = { kind: "personal", id: senderId };
    host.directory.member = () => ({ accountId: senderId, projectId: null, trustedMachine: true,
      otherWorkspaces: true, capabilities: COMMAND });
    host.directory.sharing = () => ({ projectId: null, owner: senderId, creator: { accountId: senderId, device: null },
      visibility: "private", sharedWith: [] });
    host.adapter.recoverPrompts();
    const result = await host.run(host.send(me, "waiting"));
    expect(result).toMatchObject({ ok: true, result: { state: "queued" } });
    expect(host.prompts()).toEqual(["first"]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (action === "stop") notify(host.chatId, "stop");
      busy = false;
      notify(host.chatId, "end");
      await vi.advanceTimersByTimeAsync(1999);
      expect(host.prompts()).toEqual(["first"]);
      if (action === "another Local turn") busy = true;
      await vi.advanceTimersByTimeAsync(1);
      if (action !== "end") {
        expect(host.prompts()).toEqual(["first"]);
        if (action === "stop") {
          expect(host.events.some(({ event }) => event.kind === "queue" && event.paused?.reason === "stopped")).toBe(true);
          const resume = request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId });
          expect(await host.run(resume)).toMatchObject({ ok: true, result: { resumed: true } });
        } else {
          busy = false;
          notify(host.chatId, "end");
          await vi.advanceTimersByTimeAsync(2000);
        }
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(host.prompts()).toEqual(["first", "waiting"]);
      host.adapter.stopQueuedTurns();
      expect(detach).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("restricts the app engine to the personal owner's chat operations even with an overbroad device grant", async () => {
    const host = await sharedChat();
    host.finish();
    await flush();
    let selected = true;
    Object.assign(host.port, { macOwner: { accountId: senderId, current: () => selected, busy: () => false }, requiresCommandAccess: true,
      chatChoice: () => ({ modeId: "plan", modelId: null }) });
    const launch = host.send(me, "hello");
    expect(await host.run(launch)).toMatchObject({ ok: false });
    const capabilities: typeof ALL = [...COMMAND, "commit-local", "push-publish"];
    host.directory.machine = { kind: "personal", id: senderId };
    host.directory.member = controllerId => ({ accountId: controllerId === ME ? senderId : ownerId, projectId: null,
      trustedMachine: true, otherWorkspaces: true, capabilities });
    host.directory.launchFacts = () => ({ machine: "personal", person: { trusted: true, fullTerminal: false },
      fullTerminalAccepted: false, isolatedTerminal: "none", owns: true, untrustedCanEdit: false });
    host.directory.sharing = () => ({ projectId: null, owner: senderId, creator: { accountId: senderId, device: null }, visibility: "private", sharedWith: [] });
    host.grants[ME] = grantFor(ME, { web: capabilities });
    for (const operation of ["PTY_CREATE", "checkout.write", "git.push", "git.commit", "workspace.share", "AGENT_SIGN_IN",
      "AGENT_SET_MODE", "workspace.create", "repository.prepare"]) {
      const change = request(operation, host.destination, {});
      expect(await host.run(change), operation).toMatchObject({ ok: false, reason: "not-available" });
      expect(host.ledger.get(change.input.operationId)).toBeUndefined();
      expect(host.adapter.operationCatalog().operations.find(row => row.operation === operation))
        .toMatchObject({ state: "unavailable", reason: "not-on-this-placement" });
    }
    expect(await host.adapter.read(me, { principal: me, operation: "PTY_LIST", destination: host.destination, params: {} }))
      .toMatchObject({ ok: false, reason: "not-available" });
    host.grants[ME] = grantFor(ME, { web: ["read", "run-agent"] });
    expect((await host.run(host.send(other, "other"))).ok).toBe(false);
    // Where nothing takes its files, a message never drops one without a word.
    expect(await host.run(request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "personal", attachments: [randomUUID()] })))
      .toMatchObject({ ok: false, reason: "not-available" });
    const prompt = request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "personal", modeId: "default" });
    expect((await host.run(prompt)).ok).toBe(true);
    await flush();
    expect(host.prompts()).toEqual(["first", "personal"]);
    expect(host.start.mock.calls[1]?.[0]).toMatchObject({ choice: { modeId: "plan" } });
    const chats = () => host.adapter.read(me, { principal: me, operation: "chats.list", destination: host.destination, params: {} });
    expect((await chats()).ok).toBe(true);
    const list = host.port.listChats.bind(host.port);
    host.port.listChats = async id => {
      const rows = await list(id);
      selected = false;
      return rows;
    };
    expect(await chats()).toMatchObject({ ok: false, reason: "unknown-workspace" });
    expect(host.adapter.eventAllowed(me, { hostId: HOST, profileId: PROFILE, repositoryId: "web", kind: "transcript" }, host.workspaceId)).toBe(false);
    const allowed = host.adapter.operationCatalog().operations.filter(row => row.state === "available").map(row => row.operation);
    expect(allowed.sort()).toEqual(["AGENT_CANCEL", "AGENT_PROMPT", "AGENT_RESUME_QUEUE", "AGENT_UNQUEUE", "chats.list",
      "chats.queue", "chats.upsert", "git.diff", "workspace.access", "workspace.get", "workspace.list"]);
  });

  it("keeps checkout authorship for an enrolled personal computer's commits, merges and agents without GitHub", async () => {
    const host = await sharedChat();
    host.finish();
    await flush();
    const capabilities: typeof ALL = [...COMMAND, "commit-local"];
    host.directory.machine = { kind: "personal", id: senderId };
    host.directory.member = () => ({ accountId: senderId, projectId: null, trustedMachine: true, otherWorkspaces: true, capabilities, git: null });
    host.directory.sharing = () => ({ projectId: null, owner: senderId, creator: { accountId: senderId, device: ME }, visibility: "private", sharedWith: [] });
    host.grants[ME] = grantFor(ME, { web: capabilities });
    const sha = "a".repeat(40);
    const commit = vi.fn(async (...args: unknown[]) => (args[2] as { operation: string }).operation === "git.merge"
      ? { state: "merged", sha } : { sha, branch: "main" });
    Object.assign(host.port, { changeCheckout: commit });
    const message = request("git.commit", host.destination, { message: "local", expectedIndexFingerprint: "a".repeat(64) });
    expect.soft(await host.run(message)).toMatchObject({ ok: true });
    const merge = request("git.merge", host.destination, { mode: "ff-only", expectedHead: sha, expectedTarget: sha });
    expect.soft(await host.run(merge)).toMatchObject({ ok: true });
    expect.soft(commit.mock.calls.every(call => !("gitActor" in (call[4] as object)))).toBe(true);
    const { result } = await host.run(host.send(me, "local author")) as { result: { turnId: string } };
    await flush();
    expect(host.start.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ gitActor: undefined, gitAuthor: undefined }));
    expect(commit.mock.calls.some(call => "gitAuthor" in (call[4] as object))).toBe(false);
    host.finish(result.turnId);
    await flush();

    // With GitHub connected, the name goes along as the last choice, never as the actor.
    const member = host.directory.member, gitAuthor = { name: "Cleo", email: "42+cleo@users.noreply.github.com" };
    host.directory.member = (...asked) => ({ ...member(...asked)!, git: { githubUserId: "42", ...gitAuthor } });
    await host.run(request("git.commit", host.destination, { message: "again", expectedIndexFingerprint: "a".repeat(64) }));
    expect(commit.mock.calls.at(-1)![4]).toMatchObject({ gitAuthor });
    expect(commit.mock.calls.at(-1)![4]).not.toHaveProperty("gitActor");
    await host.run(host.send(me, "listed author"));
    await flush();
    expect(host.start.mock.calls[2]?.[0]).toEqual(expect.objectContaining({ gitActor: undefined, gitAuthor }));
  });

  it("requires the sender's current Git identity and never trusts a supplied name", async () => {
    const host = await sharedChat();
    const capabilities: RemoteGrant["repositories"][string] = [...ALL, "commit-local"];
    host.grants[OTHER] = grantFor(OTHER, { web: capabilities });
    const member = host.directory.member;
    const actor = { name: "Contributor", githubUserId: "42", email: "42+contributor@users.noreply.github.com" };
    let linked = false;
    host.directory.member = (id, repo) => {
      const current = member(id, repo);
      return current && { ...current, capabilities, git: linked ? actor : null };
    };
    const commit = vi.fn(async (..._args: unknown[]) => ({ sha: "a".repeat(40), branch: "main" }));
    Object.assign(host.port, { changeCheckout: commit });
    const params = { message: "change", expectedIndexFingerprint: "a".repeat(64) };
    const missing = request("git.commit", host.destination, params, other);
    expect(await host.run(missing)).toMatchObject({ ok: false, error: { code: "git-actor-missing" } });
    expect(await host.run(request("git.commit", host.destination, { ...params, gitActor: actor }, other))).toMatchObject({ ok: false });
    expect(commit).not.toHaveBeenCalled();
    linked = true;
    expect(await host.run(missing)).toMatchObject({ ok: false, error: { code: "git-actor-missing" } });
    expect(await host.run(request("git.commit", host.destination, params, other))).toMatchObject({ ok: true });
    expect(commit.mock.calls[0]![4]).toMatchObject({ gitActor: { accountId: ownerId, ...actor } });
    expect(commit.mock.calls[0]![4]).not.toHaveProperty("gitAuthor");
    linked = false;
    expect((commit.mock.calls[0]![3] as () => boolean)()).toBe(false);
  });

  it.each(["directory-expired", "remote-access-paused"])("interrupts on %s, holds the backlog, then rechecks it when the directory returns", async reason => {
    const host = await sharedChat();
    await host.run(host.send(other, "revoked while offline"));
    await host.run(host.send(second, "eligible"));
    let expired = true;
    Object.assign(host.directory, { refusal: () => expired ? reason : null });
    await host.adapter.endTurnsWithoutAccess();
    await flush();
    expect(host.prompts()).toEqual(["first"]);
    expect(host.events.map(row => row.event)).toContainEqual(expect.objectContaining({
      kind: "done", turnId: host.turnId, stopReason: "interrupted", interruption: "unknown",
    }));
    expect(host.db.prepare("SELECT COUNT(*) AS n FROM host_prompt_queue WHERE turn_id IS NULL").get()).toEqual({ n: 2 });
    host.accounts.delete(OTHER);
    expired = false;
    await host.adapter.expirePending();
    await flush();
    expect(host.prompts()).toEqual(["first", "eligible"]);
  });

  it("ends a queued message that failed to start without calling it a restart", async () => {
    const host = await sharedChat();
    await host.run(host.send(other, "next"));
    host.port.explode.add("startTurn");
    host.finish();
    await flush();
    const end = { kind: "done", stopReason: "interrupted", interruption: "unknown" };
    expect(host.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries.at(-1)).toMatchObject(end);
    expect(host.events.map(row => row.event)).toContainEqual(expect.objectContaining(end));
  });

  it("does not promise saved output after a failed write during shutdown", async () => {
    const host = await sharedChat();
    vi.spyOn(host.transcript, "append").mockImplementationOnce(() => { throw new Error("full"); });
    host.adapter.onAgentEvent({ kind: "text", turnId: host.turnId, text: "lost" });
    host.adapter.stopQueuedTurns();
    host.finish();
    await flush();
    expect(host.events.at(-1)?.event).toMatchObject({ kind: "done", interruption: "recovered" });
    expect(host.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries.slice(-2))
      .toMatchObject([{ kind: "gap" }, { kind: "done", interruption: "recovered" }]);
  });

  it("saves the shutdown reason separately and keeps the old transcript and database version", async () => {
    const host = await sharedChat();
    const version = () => host.db.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get();
    expect(version()).toBe(41);
    host.adapter.stopQueuedTurns();
    host.finish();
    await flush();
    const end = { kind: "done", stopReason: "interrupted", interruption: "restart" };
    expect(host.events.at(-1)?.event).toMatchObject(end);
    expect(host.db.prepare("SELECT body FROM host_transcript WHERE kind = 'done'").all()).toEqual([{ body: "interrupted" }]);
    expect(version()).toBe(41);
    host.db.close();
    const reopened = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink }, undefined, host.directory, undefined, true);
    expect(reopened.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries
      .filter(entry => entry.kind === "done")).toEqual([expect.objectContaining(end)]);
  });

  it.each([
    ["a person's Stop", "cancelled", async (host: Awaited<ReturnType<typeof sharedChat>>) => { await host.stop(teammate, host.turnId); }],
    ["a person's Stop, who lost access right after", "cancelled", async (host: Awaited<ReturnType<typeof sharedChat>>) => {
      const cancel = host.port.cancelTurn.bind(host.port);
      vi.spyOn(host.port, "cancelTurn").mockImplementation(async input => { host.accounts.delete(ME); return cancel(input); });
      await host.stop(me, host.turnId);
    }],
    ["an agent that ends by itself, as OpenCode after a No", "cancelled", async (host: Awaited<ReturnType<typeof sharedChat>>) => { host.finish(); }],
    ["the agent's own look at a lost right", "interrupted", async (host: Awaited<ReturnType<typeof sharedChat>>) => { host.accounts.delete(ME); host.finish(); }],
    ["a question without an answer", "interrupted", async (host: Awaited<ReturnType<typeof sharedChat>>) => { clock.now += PERMISSION_RESPONSE_TIMEOUT_MS; await host.adapter.expirePending(); }],
    ["access that its person lost", "interrupted", async (host: Awaited<ReturnType<typeof sharedChat>>) => { host.accounts.delete(ME); await host.adapter.endTurnsWithoutAccess(); }],
  ] as const)("says what ended a turn: %s", async (_what, stopReason, end) => {
    const host = await sharedChat();
    await end(host);
    await flush();
    expect(host.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries.filter(entry => entry.kind === "done"))
      .toEqual([expect.objectContaining({ turnId: host.turnId, stopReason, ...(stopReason === "interrupted" && { interruption: "unknown" }) })]);
  });

  it("preserves an away pause even if the directory returns before anyone resumes", async () => {
    const host = await sharedChat();
    await host.run(host.send(other, "old"));
    clock.now += 86_400_000;
    let offline = true;
    Object.assign(host.directory, { refusal: () => offline ? "directory-required" : null });
    await host.adapter.expirePending();
    await flush();
    offline = false;
    await host.adapter.expirePending();
    expect(await queueOf(host)).toMatchObject({ paused: { reason: "away" }, waiting: [{ text: "old" }] });
    expect(host.prompts()).toEqual(["first"]);
  });

  it("records and publishes the authenticated sender for a started prompt", async () => {
    const host = await sharedChat();
    const { workspaceId, chatId, turnId } = host;
    const operationId = host.first.input.operationId;
    const sender = { accountId: senderId, controllerId: ME, operationId, name: null };
    expect.soft(host.result).toMatchObject({ result: { state: "started", turnId } });
    expect.soft(host.events.map(row => row.event)).toContainEqual(expect.objectContaining({
      kind: "message", workspaceId, chatId, turnId, operationId, sender, text: "first", state: "running",
    }));
    const search = host.transcript.search({ workspaceId, bindingGeneration: 1, chatIds: new Set([chatId]), query: "first" });
    expect.soft(search?.hits[0]).toMatchObject({ sender });
    expect(host.transcript.window({ workspaceId, chatId, bindingGeneration: 1 }).entries[0])
      .toMatchObject({ kind: "user", turnId, sender, text: "first" });
  });

  it("acknowledges both waiting sends before completion and runs them once in order after a lost reply", async () => {
    const host = await sharedChat();
    const next = host.send(other, "next");
    const replies = vi.fn();
    const waiting = Promise.all([host.run(next), host.run(host.send(second, "last"))]).then(replies);
    await flush();
    expect.soft(replies).toHaveBeenCalledWith([
      { ok: true, result: { state: "queued", ahead: expect.any(Number) } },
      { ok: true, result: { state: "queued", ahead: expect.any(Number) } },
    ]);
    expect.soft(await host.run(next)).toMatchObject({ ok: true, replayed: true, result: { state: "queued" } });
    expect(host.prompts()).toEqual(["first"]);
    host.finish();
    await flush();
    expect(host.prompts()).toEqual(["first", "next"]);
    host.finish(host.start.mock.calls[1]![0].turnId);
    await waiting;
    await flush();
    expect(host.prompts()).toEqual(["first", "next", "last"]);
  });

  it("refuses the 33rd waiting message without blocking a different chat", async () => {
    const host = await sharedChat();
    const waiting = Array.from({ length: 32 }, (_, index) => host.run(host.send(other, String(index))));
    await flush();
    const another = await createChat(host, host.workspaceId);
    await startTurn(host, host.workspaceId, another, other);
    expect(host.prompts()).toEqual(["first", "go"]);
    const acknowledged = vi.fn();
    void Promise.all(waiting).then(acknowledged);
    const overflow = await host.run(host.send(other, "overflow"));
    expect.soft(acknowledged).toHaveBeenCalledWith(Array.from({ length: 32 }, () =>
      expect.objectContaining({ ok: true, result: expect.objectContaining({ state: "queued" }) })));
    host.adapter.stopQueuedTurns();
    await Promise.all(waiting);
    expect(overflow).toMatchObject({ ok: false, error: { code: "queue-full" } });
  });

  it.each([false, true])("honors a saved Stop when the host crashes before cancellation finishes, another device sent=%s", async sent => {
    const host = await sharedChat();
    vi.spyOn(host.port, "cancelTurn").mockResolvedValue({ cancelled: true });
    expect(await host.stop(me, host.turnId)).toMatchObject({ result: { cancelled: true } });
    if (sent) {
      expect(await host.run(host.send(second, "next"))).toMatchObject({ result: { state: "queued" } });
      expect((await queueOf(host)).paused).toBeNull();
    }
    host.db.close();
    const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink }, undefined, host.directory, undefined, true);
    const end = restarted.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries
      .find(entry => entry.turnId === host.turnId && entry.kind === "done");
    expect(end).toMatchObject({ kind: "done", stopReason: "cancelled" });
    expect(end).not.toHaveProperty("interruption");
    expect(restarted.db.prepare("SELECT reason FROM host_turn_interruptions WHERE turn_id = ?").get(host.turnId)).toBeUndefined();
  });

  it("still acknowledges Stop if only the turn marker cannot be saved", async () => {
    const host = await sharedChat();
    vi.spyOn(host.port, "cancelTurn").mockResolvedValue({ cancelled: true });
    host.db.exec("CREATE TRIGGER reject_cause BEFORE INSERT ON host_turn_interruptions BEGIN SELECT RAISE(ABORT, 'metadata'); END");
    expect(await host.stop(me, host.turnId)).toMatchObject({ result: { cancelled: true } });
    expect((await queueOf(host)).paused).toMatchObject({ reason: "stopped" });
  });

  it("reports an unknown interruption live when only the reason cannot be written", async () => {
    const host = await sharedChat();
    host.db.exec("CREATE TRIGGER reject_cause BEFORE INSERT ON host_turn_interruptions BEGIN SELECT RAISE(ABORT, 'metadata'); END");
    host.adapter.stopQueuedTurns();
    host.finish();
    await flush();
    expect(host.events.at(-1)?.event).toMatchObject({ kind: "done", stopReason: "interrupted", interruption: "unknown" });
  });

  it("retains the ending across two boots if writing the recovery reason fails", async () => {
    const host = await sharedChat();
    host.db.exec("CREATE TRIGGER reject_cause BEFORE INSERT ON host_turn_interruptions BEGIN SELECT RAISE(ABORT, 'metadata'); END");
    const scope = { workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 };
    let db = host.db;
    for (let boot = 0; boot < 2; boot++) {
      db.close();
      const restarted = setup(host.grants, { dir: host.dir, port: host.port, sink: host.sink }, undefined, host.directory, undefined, true);
      db = restarted.db;
      expect.soft(restarted.transcript.window(scope).entries.slice(-2)).toMatchObject([
        { kind: "gap" }, { kind: "done", stopReason: "interrupted", interruption: "unknown" },
      ]);
    }
  });

  it("refuses the same operation from a second device belonging to the same person", async () => {
    const host = await sharedChat();
    const first = host.send(me, "continue");
    expect((await host.run(first)).ok).toBe(true);
    const again = request("AGENT_PROMPT", host.destination, first.params, second, first.input.operationId);
    expect((await host.run(again)).ok).toBe(false);
    expect(host.db.prepare("SELECT COUNT(*) FROM host_prompt_queue WHERE turn_id IS NULL").pluck().get()).toBe(1);
  });

  it("recovers only the waiting prompt on a fresh provider and database connection", async () => {
    const host = await sharedChat();
    const next = host.send(other, "waiting");
    void host.run(next);
    await flush();
    expect(host.ledger.get(next.input.operationId)).toBeDefined();
    expect(host.prompts()).toEqual(["first"]);
    host.db.close();
    const sink: { adapter?: HostAdapter } = {};
    const port = new FakePort(event => sink.adapter?.onAgentEvent(event));
    port.workspaces = new Map(host.port.workspaces);
    port.chats = new Map(host.port.chats);
    const start = vi.spyOn(port, "startTurn");
    const restarted = setup(host.grants, { dir: host.dir, port, sink }, undefined, host.directory, undefined, true);
    await flush();
    expect.soft(await restarted.adapter.status(other, next.input, next.params)).toMatchObject({ ok: true, result: { state: "running" } });
    expect.soft(restarted.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries)
      .toContainEqual(expect.objectContaining({ turnId: host.turnId, kind: "done", stopReason: "interrupted", interruption: "recovered" }));
    expect(start.mock.calls.map(([input]) => input.prompt)).toEqual(["waiting"]);
  });

  it("drops only the removed member's message and starts the next eligible one", async () => {
    const host = await sharedChat();
    const removed = host.send(teammate, "removed");
    const waiting = Promise.all([host.run(removed), host.run(host.send(other, "allowed"))]);
    await flush();
    host.accounts.delete(teammate.controllerId);
    await host.adapter.endTurnsWithoutAccess(teammate.controllerId);
    host.finish();
    await waiting;
    await flush();
    expect(host.prompts()).toEqual(["first", "allowed"]);
    expect(host.events.map(row => row.event)).toContainEqual(expect.objectContaining({
      kind: "message", operationId: removed.input.operationId, state: "dropped", turnId: null,
    }));
  });

  it("drops a queued message if the same controller now represents a different person", async () => {
    const host = await sharedChat();
    const waiting = host.run(host.send(other, "original sender"));
    await flush();
    host.accounts.set(OTHER, uuid(12));
    host.finish();
    await waiting;
    await flush();
    expect(host.prompts()).toEqual(["first"]);
  });

  it.each([["sender's other device", second], ["workspace owner", other]] as const)(
    "lets only the sender or owner remove work before dispatch (%s)", async (_, authorized) => {
      const host = await sharedChat();
      const next = host.send(me, "remove");
      const waiting = host.run(next);
      await flush();
      const remove = (principal: RemotePrincipal) => host.run(request("AGENT_UNQUEUE", host.destination,
        { chatId: host.chatId, operationId: next.input.operationId }, principal));
      expect(await remove(teammate)).toMatchObject({ ok: false });
      expect(await remove(authorized)).toMatchObject({ ok: true, result: { removed: true } });
      expect(await remove(authorized)).toMatchObject({ ok: true, result: { removed: false } });
      host.finish();
      await waiting;
      await flush();
      expect(host.prompts()).toEqual(["first"]);
    });

  it("puts other words in the place of one's own waiting message, from each of one's devices, and keeps them over a restart", async () => {
    const host = await sharedChat(), mine = host.send(me, "Fix it"), theirs = host.send(other, "Later");
    await host.run(mine); await host.run(theirs);
    const change = (session: RemotePrincipal, sent: { input: { operationId: string } }, prompt: string) => { const next = request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt, replaces: sent.input.operationId }, session); return { ...next, done: host.run(next) }; };
    for (const session of [other, teammate]) expect(await change(session, mine, "Delete it").done).toMatchObject({ ok: false });
    // Not even by whoever owns the workspace: these would be somebody else's words under this name.
    expect(await change(me, theirs, "Now").done).toMatchObject({ ok: false });
    const next = change(second, mine, "Fix the login");
    expect(await next.done).toMatchObject({ ok: true, result: { state: "queued", ahead: 0 } });
    // The first device still showed the old one.
    expect(await change(me, mine, "Fix the logout").done).toMatchObject({ ok: true, result: { state: "gone" } });
    expect((await queueOf(host)).waiting.map(row => row.text)).toEqual(["Fix the login", "Later"]);
    expect(new SqlitePromptStore(host.db).load()[0]!.waiting.map(row => row.prompt)).toEqual(["Fix the login", "Later"]);
    const said = host.events.flatMap(({ event }) => event.kind === "message" && event.state !== "running" ? [[event.text, event.state]] : []);
    expect(said.slice(-2)).toEqual([["Fix it", "dropped"], ["Fix the login", "queued"]]);
    expect(await host.adapter.status(me, mine.input, mine.params)).toMatchObject({ ok: true, result: { state: "dropped" } });
    host.finish(); await flush();
    expect(host.prompts()).toEqual(["first", "Fix the login"]);
    expect(await change(me, next, "Too late").done).toMatchObject({ ok: true, result: { state: "gone" } });
  });

  describe("a message that its sender changes", () => {
    async function changing() {
      const host = await sharedChat(), mine = host.send(me, "Delete the old tests"), theirs = host.send(other, "Later");
      await host.run(mine); await host.run(theirs);
      const hold = (session: RemotePrincipal, keep: boolean, sent = mine) => host.run(request("AGENT_UNQUEUE", host.destination, { chatId: host.chatId, operationId: sent.input.operationId, hold: keep }, session));
      const over = async () => { host.finish(); await flush(); };
      return { ...host, mine, theirs, hold, over };
    }

    it("doesn't start, nor what comes after it, until the other words are there", async () => {
      const w = await changing();
      // Nobody else may keep it back, not even whoever owns the workspace.
      for (const session of [other, teammate]) expect(await w.hold(session, true)).toMatchObject({ ok: false });
      expect(await w.hold(second, true)).toMatchObject({ ok: true, result: { removed: false, held: true } });
      await w.over();
      expect([w.prompts(), (await queueOf(w)).waiting.map(row => row.text)]).toEqual([["first"], ["Delete the old tests", "Later"]]);
      expect(await w.run(request("AGENT_PROMPT", w.destination, { chatId: w.chatId, prompt: "Only rename them", replaces: w.mine.input.operationId }, second))).toMatchObject({ ok: true });
      await flush();
      expect(w.prompts()).toEqual(["first", "Only rename them"]);
      expect(await w.hold(me, true)).toMatchObject({ ok: true, result: { removed: false, held: false } });
    });

    it("starts as it was once its sender leaves it so, or takes ten minutes", async () => {
      const left = await changing();
      await left.hold(me, true); await left.over();
      expect(await left.hold(me, false)).toMatchObject({ ok: true, result: { removed: false, held: false } });
      await flush();
      expect(left.prompts()).toEqual(["first", "Delete the old tests"]);
      const gone = await changing();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => { vi.useRealTimers(); });
      await gone.hold(me, true); await gone.over();
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect(gone.prompts()).toEqual(["first"]);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(gone.prompts()).toEqual(["first", "Delete the old tests"]);
    });

    it("lets go of the ones after it when it is taken out, and holds nobody up behind an earlier one", async () => {
      const w = await changing();
      await w.hold(me, true); await w.over();
      expect(await w.run(request("AGENT_UNQUEUE", w.destination, { chatId: w.chatId, operationId: w.mine.input.operationId }, me))).toMatchObject({ ok: true, result: { removed: true } });
      await flush();
      expect(w.prompts()).toEqual(["first", "Later"]);
      const last = await changing();
      await last.hold(other, true, last.theirs); await last.over();
      expect(last.prompts()).toEqual(["first", "Delete the old tests"]);
    });
  });

  it("keeps the mode and the model with its effort of the message that it replaces, and a chat that was stopped stays so", async () => {
    const host = await sharedChat(), mine = request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "old", modeId: "plan", modelId: "opus", effort: "high", speed: "fast" }, me);
    await host.run(mine); await host.stop(me, host.turnId); await flush();
    const change = request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "new", replaces: mine.input.operationId }, me);
    expect(await host.run(change)).toMatchObject({ ok: true, result: { state: "queued" } });
    await flush();
    expect([host.prompts(), (await queueOf(host)).paused]).toEqual([["first"], expect.objectContaining({ reason: "stopped" })]);
    expect(new SqlitePromptStore(host.db).load()[0]!.waiting[0]!.choice).toEqual({ modeId: "plan", modelId: "opus", effort: "high", speed: "fast" });
  });

  it("lets nobody put other words into what an agent handed over", async () => {
    const host = await sharedChat(), handed = host.send(me, "From an agent"), chat = { at: "computer", computerId: uuid(40), workspaceId: "w", chatId: "lead" } as const, handovers = new HostHandovers(host.db);
    await host.run(handed);
    const work = { version: 1, handoverId: uuid(41), sentBy: "agent", startedBy: { accountId: senderId, name: null, chat }, from: { chat, title: null, depth: 0, mode: "ask" }, handOns: 1, personAt: 1,
      to: { kind: "chat", chat: { at: "computer", computerId: uuid(42), workspaceId: host.workspaceId, chatId: host.chatId } }, text: "x" } as const;
    handovers.arrive(work, 1); handovers.begin(work, host.chatId, handed.input.operationId, false);
    for (const [operation, more] of [["AGENT_PROMPT", {}], ["AGENT_STEER", { turnId: host.turnId }]] as const)
      expect(await host.run(request(operation, host.destination, { chatId: host.chatId, prompt: "Mine", replaces: handed.input.operationId, ...more }, me))).toMatchObject({ ok: false });
    expect(await host.run(request("AGENT_UNQUEUE", host.destination, { chatId: host.chatId, operationId: handed.input.operationId, hold: true }, me))).toMatchObject({ ok: false, error: { code: "turn-not-owned" } });
    expect((await queueOf(host)).waiting.map(row => row.text)).toEqual(["From an agent"]);
  });

  describe("going on from an earlier message", () => {
    /** The first turn has ended. */
    async function rested() {
      const host = await sharedChat();
      host.finish(); await flush();
      const page = async (rewinds = true, session = me) => {
        const read = await host.adapter.read(session, { principal: session, operation: "messages.window", destination: host.destination, params: { chatId: host.chatId } }, false, undefined, rewinds);
        if (!read.ok) throw new Error(read.reason);
        return read.result as { entries: { seq: number; kind: string; text?: string }[]; rewound?: { ranges: { from: number; to: number }[]; undo?: { rewindId: string } } };
      };
      const said = async (rewinds = true) => (await page(rewinds)).entries.flatMap(entry => entry.kind === "user" ? [entry.text] : []);
      const last = async () => (await page()).entries.filter(entry => entry.kind === "user").at(-1)!.seq;
      const edit = (prompt: string, at: { from: number; lastPrompt: number }, session = me) => request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt, rewinds: at }, session);
      const reset = (at: { from: number; lastPrompt: number }, session = me) => request("chats.rewind", host.destination, { chatId: host.chatId, at }, session);
      const undo = (rewindId: string, session = me) => request("chats.undoRewind", host.destination, { chatId: host.chatId, rewindId }, session);
      const rewound = () => host.events.flatMap(({ event }) => event.kind === "rewound" ? [event] : []);
      const turn = async (session: RemotePrincipal, prompt: string) => { await host.run(host.send(session, prompt)); await flush(); host.finish(host.start.mock.calls.at(-1)![0].turnId); await flush(); };
      return { ...host, page, said, last, edit, reset, undo, rewound, turn };
    }

    it("puts other words in the place of a sent message, in one step with the new turn, and its agent hears only those", async () => {
      const host = await rested();
      await host.turn(me, "second");
      const from = await host.last(), order: string[] = [];
      host.port.forgetSession.mockImplementation(() => { order.push("forgotten"); return true; });
      host.port.beforeStart = async () => { order.push((await host.said()).join()); };
      const edited = host.edit("better", { from, lastPrompt: from });
      expect(await host.run(edited)).toMatchObject({ ok: true, result: { state: "started" } });
      await flush();
      expect(order).toEqual(["forgotten", "first"]);
      expect(host.prompts()).toEqual(["first", "second", "better"]);
      expect((host.start.mock.calls.at(-1)![0] as unknown as { said(): { messages: { text: string }[] } }).said().messages.filter(message => ["first", "second", "better"].includes(message.text)).map(message => message.text)).toEqual(["first"]);
      const to = (await host.page()).entries.find(entry => entry.text === "better")!.seq - 1;
      expect([await host.said(), (await host.page()).rewound]).toEqual([["first", "better"], { ranges: [{ from, to }] }]);
      expect(host.rewound()).toEqual([{ kind: "rewound", workspaceId: host.workspaceId, chatId: host.chatId, from, to, undone: false }]);
      // An app from before still reads everything, and isn't told of what it doesn't know.
      expect([await host.said(false), "rewound" in await host.page(false)]).toEqual([["first", "second", "better"], false]);
      // The same operation again is the same message.
      await host.run(edited); await flush();
      expect(host.prompts()).toHaveLength(3);
    });

    it("goes before what waits, also in a chat that somebody else stopped", async () => {
      const host = await sharedChat();
      await host.run(host.send(other, "Later")); await host.stop(other, host.turnId); await flush();
      expect((await queueOf(host)).paused).toMatchObject({ reason: "stopped" });
      expect(await host.run(request("AGENT_PROMPT", host.destination, { chatId: host.chatId, prompt: "better", rewinds: { from: 1, lastPrompt: 1 } }, me))).toMatchObject({ ok: true, result: { state: "started" } });
      await flush();
      expect([host.prompts(), (await queueOf(host)).waiting.map(row => row.text)]).toEqual([["first", "better"], ["Later"]]);
    });

    it("takes back a turn, and its person brings it back while nobody wrote since", async () => {
      const host = await rested(), result = await host.run(host.reset({ from: 1, lastPrompt: 1 }));
      const { rewindId, to } = (result as { result: { rewindId: string; to: number } }).result;
      expect(result).toEqual({ ok: true, result: { state: "rewound", rewindId, from: 1, to } });
      expect(await host.page()).toMatchObject({ entries: [], rewound: { ranges: [{ from: 1, to }], undo: { rewindId } } });
      const snapshot = async (rewinds: boolean) => { const prepared = await host.adapter.prepareSnapshot(me, rewinds); return (prepared as { capture(): { result: { transcripts: { entries: unknown[]; rewound?: unknown }[] } } }).capture().result.transcripts[0]!; };
      expect([(await snapshot(true)).entries, (await snapshot(true)).rewound !== undefined, (await snapshot(false)).entries.length > 0, (await snapshot(false)).rewound]).toEqual([[], true, true, undefined]);
      expect(await host.run(host.undo(rewindId, other))).toMatchObject({ ok: false });
      expect(await host.run(host.undo(rewindId, second))).toEqual({ ok: true, result: { state: "undone" } });
      expect([await host.said(), host.rewound().map(event => event.undone), host.port.forgetSession.mock.calls.length]).toEqual([["first"], [false, true], 2]);
      const again = (await host.run(host.reset({ from: 1, lastPrompt: 1 })) as { result: { rewindId: string } }).result.rewindId;
      await host.turn(teammate, "New");
      expect(await host.run(host.undo(again))).toEqual({ ok: true, result: { state: "gone" } });
      expect(await host.said()).toEqual(["New"]);
    });

    it("changes nothing where somebody wrote since, the agent works, or the message is somebody else's", async () => {
      const host = await rested(), first = { from: 1, lastPrompt: 1 };
      await host.turn(teammate, "Hers");
      const hers = await host.last(), all = { from: 1, lastPrompt: hers };
      for (const ask of [host.edit("x", first), host.reset(first)]) expect(await host.run(ask)).toEqual({ ok: true, result: { state: "gone" } });
      for (const ask of [host.edit("x", all), host.reset(all), host.edit("x", { from: hers, lastPrompt: hers })]) expect(await host.run(ask)).toMatchObject({ ok: false, error: { code: "turn-not-owned" } });
      await host.run(host.send(me, "Now")); await flush();
      const mine = await host.last(), running = host.start.mock.calls.at(-1)![0].turnId;
      for (const ask of [host.edit("x", { from: mine, lastPrompt: mine }), host.reset({ from: mine, lastPrompt: mine })]) expect(await host.run(ask)).toEqual({ ok: true, result: { state: "working" } });
      expect([host.port.forgetSession.mock.calls.length, host.rewound(), await host.said()]).toEqual([0, [], ["first", "Hers", "Now"]]);
      host.finish(running); await flush();
      // One that is about to start isn't in the record yet.
      let start!: () => void;
      host.port.beforeStart = () => new Promise<void>(resolve => { start = resolve; });
      await host.run(host.send(me, "Next")); await flush();
      expect(await host.run(host.reset({ from: mine, lastPrompt: mine }))).toEqual({ ok: true, result: { state: "working" } });
      host.port.beforeStart = undefined; start(); await flush(); host.finish(host.start.mock.calls.at(-1)![0].turnId); await flush();
      expect(await host.run(host.reset({ from: 1, lastPrompt: await host.last() }, other))).toMatchObject({ ok: true, result: { state: "rewound" } });
      expect((await host.page()).rewound?.ranges).toEqual([{ from: 1, to: expect.any(Number), by: { accountId: ownerId, controllerId: OTHER, name: null } }]);
    });

    it("takes nothing back where the agent's session can't be let go, or the message can't be kept", async () => {
      const host = await rested(), at = { from: 1, lastPrompt: 1 };
      host.port.forgetSession.mockReturnValueOnce(false);
      expect(await host.run(host.reset(at))).toEqual({ ok: true, result: { state: "working" } });
      host.port.forgetSession.mockImplementationOnce(() => { throw new Error("/Users/me: disk full"); });
      expect(await host.run(host.edit("x", at))).toMatchObject({ ok: false });
      host.db.exec("CREATE TRIGGER full BEFORE INSERT ON host_prompt_queue BEGIN SELECT RAISE(ABORT, 'full'); END;");
      expect(await host.run(host.edit("x", at))).toMatchObject({ ok: false });
      expect([await host.said(), host.rewound(), host.prompts()]).toEqual([["first"], [], ["first"]]);
    });

    it("is offered where the computer keeps the record, and needs the right to run agents", async () => {
      const host = await rested(), state = (operation: string) => host.adapter.operationCatalog().operations.find(row => row.operation === operation);
      expect(state("chats.rewind")).toMatchObject({ state: "available" });
      expect(setup().adapter.operationCatalog().operations.find(row => row.operation === "chats.rewind")).toMatchObject({ state: "unavailable" });
      host.grants[ME] = grantFor(ME, { web: ["read"] }, { epoch: me.grantEpoch });
      expect(await host.run(host.reset({ from: 1, lastPrompt: 1 }))).toMatchObject({ ok: false });
      expect(host.rewound()).toEqual([]);
    });
  });

  it("gives the whole of a waiting message to its own sender only", async () => {
    const host = await sharedChat(), long = "x".repeat(5_000), mine = host.send(me, long);
    await host.run(mine);
    const whole = async (session: RemotePrincipal) => {
      const read = await host.adapter.read(session, { principal: session, operation: "chats.queue", destination: host.destination, params: { chatId: host.chatId, whole: mine.input.operationId } });
      return (read as { result: { whole: unknown; waiting: { cut: boolean }[] } }).result;
    };
    expect(await whole(second)).toMatchObject({ whole: { operationId: mine.input.operationId, text: long }, waiting: [{ cut: true }] });
    expect(await whole(other)).toMatchObject({ whole: null, waiting: [{ cut: true }] });
  });

  it("gives a waiting message to the turn that runs, whole, and leaves it in its place where the agent doesn't take it", async () => {
    const host = await sharedChat(), long = "y".repeat(3_000), before = host.send(me, "one"), mine = host.send(me, long), after = host.send(other, "three");
    for (const sent of [before, mine, after]) await host.run(sent);
    const now = (session: RemotePrincipal, turnId = host.turnId, sent = mine) => host.run(request("AGENT_STEER", host.destination, { chatId: host.chatId, prompt: "What is shown", replaces: sent.input.operationId, turnId }, session));
    const left = async () => (await queueOf(host)).waiting.map(row => row.sender.operationId), ids = [before, mine, after].map(sent => sent.input.operationId);
    const steer = vi.fn(async (_chat: string, _turn: string, _text: string) => "queued" as "queued" | "steered" | "interrupted");
    Object.assign(host.port, { steerTurn: steer });
    expect(await now(other, host.turnId, after)).toMatchObject({ ok: true, result: { state: "turn-ended" } });
    expect(await now(me, uuid(99))).toMatchObject({ ok: true, result: { state: "turn-ended" } });
    expect(await now(me, host.turnId, after)).toMatchObject({ ok: false });
    expect(steer).not.toHaveBeenCalled();
    expect(await now(me)).toMatchObject({ ok: true, result: { state: "turn-ended" } });
    expect([await left(), steer.mock.calls.map(call => call[2])]).toEqual([ids, [long]]);
    steer.mockResolvedValueOnce("steered");
    expect(await now(second)).toMatchObject({ ok: true, result: { state: "steered" } });
    expect(await left()).toEqual([ids[0], ids[2]]);
    expect(await now(me)).toMatchObject({ ok: true, result: { state: "gone" } });
    // The agent may have it: sending it again could do the work twice.
    steer.mockRejectedValueOnce(new Error("lost"));
    expect(await now(me, host.turnId, before)).toMatchObject({ ok: true, result: { state: "interrupted" } });
    expect(await left()).toEqual([ids[2]]);
    host.finish(); await flush();
    expect(host.prompts()).toEqual(["first", "three"]);
  });

  it.each(["steered", "interrupted"] as const)("announces and records a waiting message that a turn takes once, under its own number (%s)", async outcome => {
    const host = await sharedChat(), mine = host.send(me, "mine"), id = mine.input.operationId;
    await host.run(mine);
    Object.assign(host.port, { steerTurn: async () => outcome });
    expect(await host.run(request("AGENT_STEER", host.destination, { chatId: host.chatId, prompt: "What is shown", replaces: id, turnId: host.turnId }, second))).toMatchObject({ ok: true, result: { state: outcome } });
    expect(host.events.flatMap(({ event }) => event.kind === "message" && event.text === "mine" ? [[event.state, event.turnId, event.operationId]] : []))
      .toEqual([["queued", null, id], ["running", host.turnId, id]]);
    expect(host.db.prepare("SELECT s.operation_id FROM host_transcript t JOIN host_transcript_senders s USING (turn_id, seq) WHERE t.kind = 'user' ORDER BY t.seq DESC LIMIT 1").pluck().get()).toBe(id);
  });

  it.each(["read", "stopped before read"])("keeps a Remote Codex Send now message exactly once (%s)", async action => {
    const host = await sharedChat(), mine = host.send(me, "correction");
    await host.run(mine);
    let settle!: (result: "steered" | "turn-ended") => void;
    Object.assign(host.port, { steerTurn: () => new Promise(resolve => { settle = resolve; }) });
    const asked = host.run(request("AGENT_STEER", host.destination,
      { chatId: host.chatId, prompt: "correction", replaces: mine.input.operationId, turnId: host.turnId }, me));
    await vi.waitFor(() => expect(settle).toBeDefined());
    const read = action === "read";
    if (!read) await host.stop(me, host.turnId);
    settle(read ? "steered" : "turn-ended");
    await asked;
    await flush();
    const queue = await queueOf(host);
    const count = host.db.prepare("SELECT count(*) FROM host_transcript_senders WHERE operation_id = ?").pluck().get(mine.input.operationId);
    expect(count).toBe(read ? 1 : 0);
    expect(queue.waiting.map(row => row.text)).toEqual(read ? [] : ["correction"]);
    if (!read) expect(queue.paused?.reason).toBe("stopped");
    expect(host.prompts()).toEqual(["first"]);
  });

  it("leaves a waiting message in its place, and out of the record, when this computer stops before the turn took it", async () => {
    const host = await sharedChat(), mine = host.send(me, "mine"), id = mine.input.operationId;
    await host.run(mine);
    let answer!: (outcome: "steered") => void;
    Object.assign(host.port, { steerTurn: () => new Promise(resolve => { answer = resolve; }) });
    const asked = host.run(request("AGENT_STEER", host.destination, { chatId: host.chatId, prompt: "mine", replaces: id, turnId: host.turnId }, me));
    await flush();
    host.adapter.stopQueuedTurns();
    answer("steered");
    expect(await asked).toMatchObject({ ok: true, result: { state: "turn-ended" } });
    expect(new SqlitePromptStore(host.db).load()[0]?.waiting.map(message => message.prompt)).toEqual(["mine"]);
    expect(host.db.prepare("SELECT count(*) FROM host_transcript_senders WHERE operation_id = ?").pluck().get(id)).toBe(0);
  });

  it.each(["steered", "queued"] as const)("removes no message that a turn is just being asked to take, which answers %s", async outcome => {
    const host = await sharedChat(), mine = host.send(me, "mine");
    await host.run(mine);
    let answer!: (outcome: "steered" | "queued") => void;
    Object.assign(host.port, { steerTurn: () => new Promise(resolve => { answer = resolve; }) });
    const asked = host.run(request("AGENT_STEER", host.destination, { chatId: host.chatId, prompt: "mine", replaces: mine.input.operationId, turnId: host.turnId }, me));
    await flush();
    const remove = () => host.run(request("AGENT_UNQUEUE", host.destination, { chatId: host.chatId, operationId: mine.input.operationId }, second));
    expect(await remove()).toMatchObject({ ok: true, result: { removed: false } });
    answer(outcome); await asked; await flush();
    const said = host.db.prepare("SELECT body FROM host_transcript WHERE kind = 'user'").pluck().all().filter(body => String(body).includes("mine")).length;
    expect([said, (await queueOf(host)).waiting.map(row => row.text)]).toEqual(outcome === "steered" ? [1, []] : [0, ["mine"]]);
    expect(await remove()).toMatchObject({ ok: true, result: { removed: outcome === "queued" } });
    host.finish(); await flush();
    expect(host.prompts()).toEqual(["first"]);
  });

  it("starts no message that a turn is just being asked to take, and starts it when that turn ended without it", async () => {
    const host = await sharedChat(), mine = host.send(me, "mine");
    await host.run(mine);
    let answer!: (outcome: "turn-ended") => void;
    Object.assign(host.port, { steerTurn: () => new Promise(resolve => { answer = resolve; }) });
    const asked = host.run(request("AGENT_STEER", host.destination, { chatId: host.chatId, prompt: "mine", replaces: mine.input.operationId, turnId: host.turnId }, me));
    await flush(); host.finish(); await flush();
    expect(host.prompts()).toEqual(["first"]);
    answer("turn-ended");
    expect(await asked).toMatchObject({ ok: true, result: { state: "turn-ended" } });
    await flush();
    expect(host.prompts()).toEqual(["first", "mine"]);
  });

  it("receipts a resume from a teammate and never resumes a later pause on replay", async () => {
    const host = await sharedChat();
    await host.run(host.send(other, "waiting"));
    await host.stop(me, host.turnId);
    await flush();
    const resume = request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId }, teammate);
    expect(await host.run(resume)).toEqual({ ok: true, result: { resumed: true } });
    await flush();
    expect(host.prompts()).toEqual(["first", "waiting"]);
    await host.run(host.send(other, "later"));
    await host.stop(me, host.start.mock.calls[1]![0].turnId);
    await flush();
    expect(await host.run(resume)).toEqual({ ok: true, replayed: true, result: { resumed: true } });
    expect(host.prompts()).toEqual(["first", "waiting"]);
  });

  it("lets a current participant resume a paused queue but refuses a stale grant", async () => {
    const host = await sharedChat();
    const pending = host.send(other, "waiting");
    await host.run(pending);
    await host.stop(me, host.turnId);
    await flush();
    const resume = (session: RemotePrincipal) => host.run(request("AGENT_RESUME_QUEUE", host.destination, { chatId: host.chatId }, session));
    expect(await resume({ ...other, grantEpoch: 2 })).toMatchObject({ ok: false });
    expect(host.prompts()).toEqual(["first"]);
    expect(await resume(other)).toMatchObject({ ok: true, result: { resumed: true } });
    await flush();
    expect(host.prompts()).toEqual(["first", "waiting"]);
  });

  it("rechecks ownership on removal and makes the drop visible to the original sender", async () => {
    const host = await sharedChat();
    const next = host.send(me, "remove");
    await host.run(next);
    host.directory.sharing = () => ({ owner: host.accounts.get(teammate.controllerId)!, projectId: uuid(11), visibility: "project", sharedWith: [], creator: { accountId: senderId, device: ME } });
    const remove = (session: RemotePrincipal) =>
      host.run(request("AGENT_UNQUEUE", host.destination, { chatId: host.chatId, operationId: next.input.operationId }, session));
    expect(await remove(other)).toMatchObject({ ok: false });
    expect(await remove(teammate)).toMatchObject({ ok: true, result: { removed: true } });
    expect(await host.adapter.status(me, next.input, next.params)).toMatchObject({ ok: true, result: { state: "dropped" } });
    host.finish();
    await flush();
    expect(host.prompts()).toEqual(["first"]);
  });

  it("refuses an unenrolled native prompt without Edit or Terminal before saving and starts the owner's next message", async () => {
    const host = await sharedChat(undefined, false);
    host.finish();
    await flush();
    Object.assign(host.port, { requiresCommandAccess: true });
    host.grants[OTHER] = grantFor(OTHER, { web: ALL });
    const denied = host.send(other, "denied");
    expect.soft(await host.run(denied)).toMatchObject({ ok: false, reason: "capability-not-granted" });
    expect(host.ledger.get(denied.input.operationId)).toBeUndefined();
    expect(new SqlitePromptStore(host.db).status(denied.input.operationId)).toBeUndefined();
    expect((await queueOf(host)).waiting).toHaveLength(0);
    expect(await host.run(host.send(me, "next"))).toMatchObject({ result: { state: "started" } });
    await flush();
    expect(host.prompts()).toEqual(["first", "next"]);
  });

  it.each(["edit", "terminal"])("keeps an unenrolled device without %s out of the native agent queue", async missing => {
    const host = await sharedChat(undefined, false);
    Object.assign(host.port, { requiresCommandAccess: true });
    const lost = host.send(other, "permission withdrawn");
    expect(await host.run(lost)).toMatchObject({ result: { state: "queued" } });
    host.grants[OTHER] = grantFor(OTHER, { web: COMMAND.filter(name => name !== missing) });
    const denied = { ok: false, reason: "capability-not-granted" };
    expect.soft(await host.run(host.send(other, "denied"))).toMatchObject(denied);
    expect.soft(await host.steer(other, host.turnId)).toMatchObject(denied);
    expect(await host.run(host.send(me, "still allowed"))).toMatchObject({ result: { state: "queued" } });
    host.finish();
    await flush();
    expect.soft(await host.adapter.status(other, lost.input, lost.params)).toMatchObject({ result: { state: "dropped" } });
    expect(host.prompts()).toEqual(["first", "still allowed"]);
  });

  it("refuses Stop after Run agent is withdrawn, even for a visible chat", async () => {
    const host = await sharedChat();
    host.grants[teammate.controllerId] = grantFor(teammate.controllerId, { web: ["read"] });
    expect(await host.stop(teammate, host.turnId)).toMatchObject({ ok: false });
    expect(host.port.calls).not.toContain("cancelTurn");
    expect(host.port.provider.running(host.chatId)).toBe(true);
  });

  it("allows a teammate with Run agent to stop exactly the named turn and take over", async () => {
    const host = await sharedChat();
    expect(await host.stop(teammate, host.turnId)).toMatchObject({ ok: true, result: { cancelled: true } });
    const next = await startTurn(host, host.workspaceId, host.chatId, teammate);
    await flush();
    expect(await host.stop(me, host.turnId)).toMatchObject({ ok: true, result: { cancelled: false } });
    expect(host.port.provider.running(host.chatId)).toBe(true);
    expect(host.transcript.window({ workspaceId: host.workspaceId, chatId: host.chatId, bindingGeneration: 1 }).entries)
      .toContainEqual(expect.objectContaining({ turnId: next, kind: "user", sender: expect.objectContaining({ accountId: host.accounts.get(teammate.controllerId) }) }));
  });

  it("lets the sender steer from a different grant without starting a second turn", async () => {
    const host = await sharedChat();
    expect(await host.steer(second, host.turnId)).toMatchObject({ ok: true, result: { state: "steered" } });
    host.finish();
    await flush();
    expect(host.prompts()).toEqual(["first"]);
  });

  it("queues a teammate's steer as their own message", async () => {
    const host = await sharedChat();
    expect(await host.steer(other, host.turnId)).toMatchObject({ ok: true, result: { state: "queued" } });
    expect(host.prompts()).toEqual(["first"]);
    host.finish();
    await flush();
    expect(host.prompts()).toEqual(["first", "change course"]);
    expect(host.events.map(row => row.event)).toContainEqual(expect.objectContaining({
      kind: "message", state: "running", text: "change course", sender: expect.objectContaining({ accountId: ownerId }),
    }));
  });

  it("does not apply a late steer to the sender's next turn", async () => {
    const host = await sharedChat();
    host.finish();
    const next = await startTurn(host, host.workspaceId, host.chatId);
    const late = await host.steer(me, host.turnId);
    expect(late).toMatchObject({ ok: true, result: { state: "turn-ended" } });
    expect(host.port.steerTurn).not.toHaveBeenCalled();
    host.finish(next);
    await flush();
    expect(host.prompts()).toEqual(["first", "go"]);
  });

  it("offers pending requests and snapshots to the sender's other device only", async () => {
    const host = await sharedChat();
    const requests = [permissionOf(host, host.turnId)];
    for (const principal of [other, second]) {
      const expected = { ok: true, result: { requests: principal === second ? requests : [] } };
      expect.soft(await host.adapter.pendingRequests(principal)).toMatchObject(expected);
      const snapshot = await host.adapter.prepareSnapshot(principal);
      if (!("capture" in snapshot)) throw new Error("Missing snapshot");
      expect.soft(snapshot.capture()).toMatchObject(expected);
    }
  });

  it.each(["permission", "question"] as const)("accepts one %s answer across devices and excludes the workspace owner", async kind => {
    const host = await sharedChat([kind === "permission" ? { kind, title: "Allow?" } : { kind, prompt: "Which?" }]);
    expect(await host.answer(other, kind)).toMatchObject({ ok: false, reason: "not-turn-owner" });
    const gate = deferred();
    host.port.hold.answer = gate.promise;
    const response = host.answer(second, kind);
    await flush();
    const contender = host.answer(me, kind);
    gate.release();
    expect(await response).toEqual({ ok: true, result: { answered: true } });
    expect(await contender).toMatchObject({ ok: false, reason: "wrong-request" });
    expect(host.port.provider.received).toHaveLength(1);
  });

  it("rejects an answer from the original controller after an account change", async () => {
    const host = await sharedChat();
    host.accounts.set(ME, uuid(12));
    expect(await host.answer(me, "permission")).toMatchObject({ ok: false });
    expect(host.port.provider.received).toHaveLength(0);
  });
});
