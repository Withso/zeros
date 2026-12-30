import { expect, it } from "vitest";
import { BLANK, useSessionsStore } from "../sessions-store";
import { CLOUD_COMPUTER_WAIT_MS, cloudComputerWaitDue, cloudPromptAccepted, cloudPromptView, cloudPromptSessionPatch, projectCloudPromptSession,
  cloudPromptTurnActivity } from "../cloud-prompt-presentation";
import { withCloudTurnPresentation } from "../cloud-turn-presentation";
import { emptyPromptJournal, type PromptJournalRecord } from "../cloud-prompt-channel";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { settledTurnFailurePresentation, turnFooterStatusLabel } from "../turn-footer";
import { turnFailureForCard } from "../turn-failure";
import { settledFirstPromptForTitle } from "../chat-title";
import type { AgentSessionState } from "../use-agent-session";
import { queuedTranscriptPresentation } from "./helpers/queued-transcript-presentation";
const cwd = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
function journal(): PromptJournalRecord {
  const record = emptyPromptJournal({ backend: "https://api.example.test", accountId: "account", organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222", chatId: "chat" });
  record.entries = ["one", "two"].map((id, order) => ({ order, phase: "saved", state: "queued", updatedAt: 1, payload: {
    chatId: "chat", userMessageId: id, agentId: "codex", prompt: [{ type: "text", text: id }], startedAt: order + 1,
  } })); return record;
}
it("keeps a pending Codex steer in Waiting for agent across reload until read", () => {
  const record = journal();
  const [head, steer] = record.entries;
  head.state = "accepted";
  head.payload.mode = steer.payload.mode = "steer";
  for (const state of ["queued", "inboxed", "dispatching"] as const) {
    steer.state = state;
    const view = cloudPromptView(record, "busy");
    expect(view.rows[0].queued).toBeUndefined();
    expect(view.rows[1]).toMatchObject({ queued: true, queuedEditable: false, queuedDelivery: "sending" });
    expect(view.waiting).toBe(false);
    expect(view.activeId).toBe("one");
  }
  steer.state = "completed";
  expect(cloudPromptView(record, "busy").rows[1].queued).toBeUndefined();
});

it("dims a Send now message in the chat until Claude has read it, also after a reload", () => {
  const record = journal(), [head, steer] = record.entries;
  head.payload.agentId = steer.payload.agentId = "claude"; head.state = "accepted"; steer.payload.mode = "steer";
  const slot = { ...BLANK, cwd, agentId: "claude", messages: [{ id: "one", kind: "text" as const, role: "user" as const, text: "one", createdAt: 1 }] };
  const shown = (status = "busy") => {
    const session = projectCloudPromptSession({ ...slot, ...cloudPromptSessionPatch(slot, cloudPromptView(record, status)) });
    return queuedTranscriptPresentation(session.messages, session);
  };
  for (const state of ["queued", "inboxed", "dispatching"] as const) {
    steer.state = state;
    expect(shown().queuedMessages).toEqual([]);
    expect(shown().visibleMessages.at(-1)).toMatchObject({ id: "two", queued: true, queuedDelivery: "sending", queuedEditable: false, steeredTurnId: "one" });
  }
  // The running line stays one line, counting from the turn's own start.
  const session = projectCloudPromptSession({ ...slot, ...cloudPromptSessionPatch(slot, cloudPromptView(record, "busy")) }), turns = groupMessagesIntoTurns(session.messages);
  expect(turns.map((_turn, index) => cloudPromptTurnActivity(session, turns, index))).toMatchObject([{ activityTail: false }, { activityTail: true, state: "accepted", startedAt: 1 }]);
  steer.state = "inboxed"; expect(shown("waking").visibleMessages.map(row => row.id)).toEqual(["one"]);
  // The worker reports the message as completed once Claude has read it, and records it in the same turn.
  steer.state = "completed";
  expect(shown().visibleMessages.at(-1)).toMatchObject({ id: "two" }); expect(shown().visibleMessages.at(-1)).not.toHaveProperty("queued");
  // Without a running turn the message starts one, and waits for nothing.
  head.state = "completed"; steer.state = "dispatching";
  expect(shown().visibleMessages.at(-1)).not.toHaveProperty("queued"); expect(shown().visibleMessages.at(-1)).not.toHaveProperty("steeredTurnId");
});

it.each(["codex", "claude"] as const)("retains a stopped %s outbox correction exactly as a cancelled waiting prompt", agent => {
  const record = journal();
  for (const entry of record.entries) {
    entry.payload.agentId = agent;
    entry.state = "cancelled";
    entry.cancelRequested = true;
  }
  record.entries[1].payload.mode = "steer";
  const view = cloudPromptView(record, "ready");
  const slot = { ...BLANK, cwd, agentId: agent };
  const visible = projectCloudPromptSession({ ...slot, ...cloudPromptSessionPatch(slot, view) });
  expect(visible.messages.map(row => row.id)).toEqual(["one", "two"]);
  expect(visible.queuePaused).toBe(false);
  expect(view.presentations?.two).toMatchObject({ status: "cancelled", stopReason: "cancelled" });
});

it("shows instant ordinary bubbles while running even with no bridge or driver, and queues only while the VM is unavailable", () => {
  const slot = { ...BLANK, cwd, agentId: "codex", status: "reconnecting" as const }, record = journal();
  for (const vmState of ["ready", "busy", "provisioning", "waking", "stopped"]) {
    const view = cloudPromptView(record, vmState), patch = cloudPromptSessionPatch(slot, view);
    const visible = projectCloudPromptSession({ ...slot, ...patch });
    expect(visible.messages.map(row => row.kind === "text" && !!row.queued)).toEqual(Array(2).fill(!["ready", "busy"].includes(vmState)));
    expect(visible.status === "streaming").toBe(["ready", "busy"].includes(vmState));
    expect(view.states.one).toBe("queued");
    expect(visible.cloudPromptPending).toBeFalsy();
  }
});
it("keeps future sends out of native reducers and below the active turn's output, without duplicate bubbles", () => {
  const record = journal(); record.entries[0]!.state = "accepted";
  const canonical = [{ id: "one", kind: "text" as const, role: "user" as const, text: "one", createdAt: 1 },
    { id: "answer", kind: "text" as const, role: "agent" as const, text: "ok", createdAt: 3 }];
  const slot = { ...BLANK, cwd, agentId: "codex", messages: canonical, ...cloudPromptSessionPatch({ ...BLANK, cwd }, cloudPromptView(record, "ready")) };
  const view = projectCloudPromptSession(slot), turns = groupMessagesIntoTurns(view.messages);
  expect(turns[0]?.events.map(row => row.id)).toEqual(["answer"]); expect(turns[1]?.userPrompt?.id).toBe("two");
  expect(slot.messages).toBe(canonical); expect(view.messages.map(row => row.id)).toEqual(["one", "answer", "two"]);
  expect(projectCloudPromptSession(slot)).toBe(view);
});
it("keeps an unadmitted failure before a later native turn, using message identities rather than matching text", () => {
  const record = journal(); record.entries[0]!.phase = "refused";
  record.entries[0]!.failure = "This message wasn't accepted. Retry to send it again.";
  record.entries[1]!.state = "completed";
  const slot = { ...BLANK, cwd, messages: [
    { id: "two", kind: "text" as const, role: "user" as const, text: "two", createdAt: 2 },
    { id: "answer", kind: "text" as const, role: "agent" as const, text: "ok", createdAt: 3 },
  ], cloudOutbox: cloudPromptView(record, "ready") };
  expect(projectCloudPromptSession(slot).messages.map(row => row.id)).toEqual(["one", "two", "answer"]);
});
it("shows an ended message only with the history it belongs to, and one that still waits at once", () => {
  const record = journal(); record.entries[0]!.state = "cancelled";
  const ids = (slot: object) => projectCloudPromptSession({ ...BLANK, cwd, cloudOutbox: cloudPromptView(record, "stopped"), ...slot }).messages.map(row => row.id);
  expect(ids({ transcriptState: "loading" })).toEqual(["two"]);
  // A remembered window stands while it is read again, and so does what belongs to it.
  expect(ids({ transcriptState: "loading", transcriptPresentation: { source: "cache" } })).toEqual(["one", "two"]);
  expect(ids({ transcriptState: "resident" })).toEqual(["one", "two"]);
});
it("does not recreate completed prompt-only history before the native resident window", () => {
  const record = journal(); record.entries[0]!.state = "completed";
  const slot = { ...BLANK, cwd, transcriptState: "resident" as const, messages: [
    { id: "two", kind: "text" as const, role: "user" as const, text: "two", createdAt: 2 },
  ], cloudOutbox: cloudPromptView(record, "ready") };
  expect(projectCloudPromptSession(slot).messages.map(row => row.id)).toEqual(["two"]);
});
it.each(["completed", "cancelled", "accepted"] as const)("keeps pre-cut %s receipts durable without resurrecting their bubbles or activity", state => {
  const record = journal();
  for (const [index, entry] of record.entries.entries()) {
    entry.receipt = { chatId: "chat", userMessageId: entry.payload.userMessageId, workspaceId: "22222222-2222-4222-8222-222222222222",
      epoch: index === 0 ? "1" : "2", sequence: String(index + 1), acceptedAt: new Date(1).toISOString(), workspaceState: "running" };
  }
  record.entries[0]!.state = state;
  const slot = { ...BLANK, cwd, transcriptHistoryState: { revision: 1, beforeEpoch: "2" } };
  const view = cloudPromptView(record, "ready"), patched = { ...slot, ...cloudPromptSessionPatch(slot, view) };
  expect(projectCloudPromptSession(patched).messages.map(row => row.id)).toEqual(["two"]);
  expect(patched.foregroundTurnId).toBe("two");
  expect(record.entries).toHaveLength(2);
  const restored = { ...slot, messages: [view.rows[0]!], ...cloudPromptSessionPatch({ ...slot, messages: [view.rows[0]!] }, view) };
  expect(projectCloudPromptSession(restored).messages.map(row => row.id)).toEqual(["one", "two"]);
});
it("settles an interrupted receipt after a mid-turn restart and preserves the failed prompt for retry", () => {
  const record = journal(); record.entries[0]!.state = "interrupted"; record.entries.splice(1);
  const slot = { ...BLANK, cwd, agentId: "codex", status: "streaming" as const, foregroundTurnId: "one", activeTurnStartedAt: 1 };
  const view = projectCloudPromptSession({ ...slot, ...cloudPromptSessionPatch(slot, cloudPromptView(record, "ready")) });
  expect(view).toMatchObject({ status: "ready", activeTurnStartedAt: null, cloudPromptPending: false });
  expect(view.messages[0]).toMatchObject({ id: "one", recoveryFailure: { message: "The worker restarted before this turn finished", kind: "transport-closed" } });
});

it.each(["refused", "cancel-requested", "pending"] as const)("keeps a new %s send's original pending semantics after filtering old receipts", phase => {
  const record = journal();
  record.entries[0]!.state = "accepted";
  record.entries[0]!.receipt = { chatId: "chat", userMessageId: "one", workspaceId: "22222222-2222-4222-8222-222222222222",
    epoch: "1", sequence: "1", acceptedAt: new Date(1).toISOString(), workspaceState: "running" };
  if (phase === "refused") record.entries[1]!.phase = "refused";
  if (phase === "cancel-requested") record.entries[1]!.cancelRequested = true;
  const slot = { ...BLANK, cwd, transcriptHistoryState: { revision: 1, beforeEpoch: "2" } };
  const patch = cloudPromptSessionPatch(slot, cloudPromptView(record, "ready"));
  expect(patch.cloudOutbox?.pendingCount).toBe(phase === "refused" ? 0 : 1);
  expect(patch.cloudOutbox?.pendingId).toBe(phase === "pending" ? "two" : undefined);
  expect(projectCloudPromptSession({ ...slot, ...patch }).messages.map(row => row.id)).toEqual(["two"]);
});
it("settles idle Stop without an error or duplicate banner and preserves Local Personal and organization-local by identity", () => {
  const record = journal(); record.entries = [];
  const slot = { ...BLANK, cwd, cloudStop: { operationId: "stop", turnId: null, state: "pending" as const } };
  expect(cloudPromptSessionPatch(slot, cloudPromptView(record, "stopped"))).toMatchObject({ cloudStop: undefined, error: null });
  for (const cwd of ["/personal", "/organization-local"]) { const local = { ...BLANK, cwd }; expect(projectCloudPromptSession(local)).toBe(local); }
});
it("puts activity on the running provider turn even when later saved messages form the visual tail", () => {
  const record = journal(); record.entries[0]!.state = "accepted";
  const slot = { ...BLANK, cwd, ...cloudPromptSessionPatch({ ...BLANK, cwd }, cloudPromptView(record, "ready")) };
  const turns = groupMessagesIntoTurns(projectCloudPromptSession(slot).messages);
  expect(cloudPromptTurnActivity(slot, turns, 0)).toMatchObject({ active: true, activityTail: true, durable: true });
  expect(cloudPromptTurnActivity(slot, turns, 1)).toMatchObject({ active: false, activityTail: false, durable: true });
});
it("cannot restart a natively completed turn from a lagging accepted receipt", () => {
  const record = journal(); record.entries[0]!.state = "accepted";
  const view = cloudPromptView(record, "ready");
  const slot = { ...BLANK, cwd, status: "ready" as const, foregroundTurnId: "one", activeTurnStartedAt: null, cloudOutbox: view };
  record.entries.push({ ...record.entries[1]!, order: 2, payload: { ...record.entries[1]!.payload, userMessageId: "three" } });
  const patched = { ...slot, ...cloudPromptSessionPatch(slot, cloudPromptView(record, "ready")) };
  expect(patched.status).toBe("ready"); expect(patched.activeTurnStartedAt).toBeNull();
  const turns = groupMessagesIntoTurns(projectCloudPromptSession(patched).messages);
  expect(cloudPromptTurnActivity(patched, turns, 0).active).toBe(false);
});
it("preserves saved cloud sends when an execution is re-adopted, without transferring them to a Local slot", () => {
  const record = journal(), view = cloudPromptView(record, "ready");
  const state = useSessionsStore.getState();
  state.setSession("rebind", { ...BLANK, cwd, agentId: "codex", cloudOutbox: view });
  state.setSession("rebind", { ...BLANK, cwd, agentId: "codex", executionId: "new-process", sessionId: "new-process" });
  expect(useSessionsStore.getState().sessions.rebind?.cloudOutbox).toBe(view);
  state.setSession("rebind", { ...BLANK, cwd: "/personal", agentId: "codex" });
  expect(useSessionsStore.getState().sessions.rebind?.cloudOutbox).toBeUndefined(); state.removeSession("rebind");
});

it("does not clear a legacy turn or its admission wait when the capability arrives with an empty outbox", () => {
  const record = journal(); record.entries = [];
  const legacy = { ...BLANK, cwd, status: "streaming" as const, foregroundTurnId: "older", activeTurnStartedAt: 1,
    cloudPromptPending: true, queuePaused: true, cloudSendWait: { state: "waiting" as const, phase: "sending" as const, startedAt: 1 } };
  const next = { ...legacy, ...cloudPromptSessionPatch(legacy, cloudPromptView(record, "ready")) };
  expect(next.cloudPromptPending).toBe(true); expect(next.cloudSendWait).toBe(legacy.cloudSendWait); expect(next.queuePaused).toBe(true);
  const stopping = { ...next, cloudStop: { operationId: "stop", state: "pending" as const, turnId: "older" } };
  const settled = { ...stopping, ...cloudPromptSessionPatch(stopping, cloudPromptView(record, "ready")) };
  expect(settled.status).toBe("streaming"); expect(settled.activeTurnStartedAt).toBe(1);
});
it.each(["queued", "inboxed", "dispatching", "accepted"] as const)("anchors a %s prompt's live timer at the user's send", state => {
  const record = journal(); record.entries = [record.entries[0]!]; record.entries[0]!.state = state;
  record.entries[0]!.receipt = { epoch: "0", sequence: "1" } as never; record.entries[0]!.payload.startedAt = 1234;
  const base = { ...BLANK, cwd, agentId: "codex", status: "ready" as const };
  const slot = { ...base, ...cloudPromptSessionPatch(base, cloudPromptView(record, "ready")) };
  const turns = groupMessagesIntoTurns(projectCloudPromptSession(slot).messages);
  expect(cloudPromptTurnActivity(slot, turns, turns.length - 1)).toMatchObject({ active: true, startedAt: 1234 });
});
it("presents a shared workspace's agent-login refusal as the person's own provider sign-in, on that message", () => {
  const record = journal();
  Object.assign(record.entries[0]!, { phase: "refused", failure: "Connect your Claude account to send messages in this workspace.", refusal: { code: "agent_login_required", agent: "claude" } });
  const row = cloudPromptView(record, "ready").rows.find(value => value.id === "one")!;
  expect(row.recoveryFailure).toEqual({ kind: "auth-required", message: "Connect your Claude account to send messages in this workspace.",
    cloud: { source: "provider", provider: "claude", reason: "auth-required" }, ownAccount: true });
});

it("Creator pays: a refusal for the Creator's login keeps Retry but is not the sender's own sign-in; no Creator is its own reason", () => {
  const record = journal();
  Object.assign(record.entries[0]!, { phase: "refused", failure: "The workspace's Creator needs to connect Claude before messages can run here.",
    refusal: { code: "agent_login_required", agent: "claude", loginRequiredFrom: "creator" } });
  expect(cloudPromptView(record, "ready").rows.find(value => value.id === "one")!.recoveryFailure).toEqual({ kind: "auth-required",
    message: "The workspace's Creator needs to connect Claude before messages can run here.",
    cloud: { source: "provider", provider: "claude", reason: "auth-required", loginRequiredFrom: "creator" } });
  Object.assign(record.entries[0]!, { failure: "This workspace has no Creator. An admin can reassign it.", refusal: { code: "workspace_creator_required" } });
  expect(cloudPromptView(record, "ready").rows.find(value => value.id === "one")!.recoveryFailure).toEqual({ kind: "creator-required",
    message: "This workspace has no Creator. An admin can reassign it." });
});
it("keeps the refused copy in chat while a new copy waits, without guessing from old refusal text", () => {
  const record = journal(), original = record.entries[0]!;
  original.phase = "refused";
  original.state = undefined;
  original.failure = "This message wasn't accepted. Retry to send it again.";
  const old = cloudPromptView(record, "failed");
  expect(old.rows[0]?.recoveryFailure?.kind).toBe("transport-closed");
  original.refusal = { code: "workspace_unavailable" };
  const waking = cloudPromptView(record, "waking", old);
  expect(waking.rows[0]?.recoveryFailure).toEqual({ kind: "workspace-start-failed", message: original.failure });
  expect(waking.rows.filter(row => row.queued).map(row => row.id)).toEqual(["two"]);
  expect(cloudPromptView(record, "ready", waking).waiting).toBe(false);
});
it("labels a message cancelled because its workspace failed to start as a start failure, never as stopped by user", () => {
  const record = journal();
  record.entries[0] = { ...record.entries[0]!, state: "cancelled", cancelRequested: true, startFailed: true };
  record.entries[1] = { ...record.entries[1]!, state: "cancelled", cancelRequested: true };
  const view = cloudPromptView(record, "failed");
  const ending = (id: string) => {
    const presentation = view.presentations![id]!, row = view.rows.find(value => value.id === id)!;
    const card = turnFailureForCard({ events: [], turnId: id, recoveryFailure: row.recoveryFailure,
      status: presentation.status, stopReason: presentation.stopReason ?? null });
    const settled = settledTurnFailurePresentation(card, false);
    return { card, label: turnFooterStatusLabel({ status: presentation.status, stopReason: presentation.stopReason ?? null },
      presentation.stopReason ?? null, settled.label) };
  };
  const failedStart = ending("one");
  expect(failedStart.label).toBe("WORKSPACE FAILED TO START");
  expect(failedStart.card?.message).toBe("The workspace failed to start before this message ran. Retry to send it again.");
  expect(ending("two")).toEqual({ card: null, label: "STOPPED BY USER" });
});
it("calls a failed message undelivered only when no turn began, and lets the worker's own notice name the reason", () => {
  const record = journal();
  // Refused before any agent ran (or a control plane that does not say): it was never delivered.
  record.entries[0] = { ...record.entries[0]!, state: "failed" };
  expect(cloudPromptView(record, "ready").rows.find(value => value.id === "one")!.recoveryFailure)
    .toEqual({ kind: "protocol-error", message: "This message could not be delivered. Retry to send it again." });
  record.entries[0] = { ...record.entries[0]!, state: "failed", begun: true };
  const row = cloudPromptView(record, "ready").rows.find(value => value.id === "one")!;
  expect(row.recoveryFailure).toEqual({ kind: "protocol-error", message: "The agent could not complete this request." });
  const rateLimited = { id: "notice-failure:one", kind: "error_notice" as const, severity: "error" as const, recoverable: false, createdAt: 3,
    message: "The provider's usage or rate limit was reached. Try again later.", turnFailure: { turnId: "one", kind: "rate-limited" } };
  expect(turnFailureForCard({ events: [rateLimited], turnId: "one", recoveryFailure: row.recoveryFailure, status: "failed" }))
    .toMatchObject({ kind: "rate-limited", message: rateLimited.message });
  expect(turnFailureForCard({ events: [], turnId: "one", recoveryFailure: row.recoveryFailure, status: "failed" }))
    .toMatchObject({ message: "The agent could not complete this request." });
});
it("names an automatic stop's cause on its ending, and keeps a person's Stop or an unknown cause as stopped by user", () => {
  const record = journal();
  record.entries.push(...["three", "four"].map((id, index) => ({ ...record.entries[0]!, order: index + 2,
    payload: { ...record.entries[0]!.payload, userMessageId: id } })));
  const causes: Record<string, "user" | "worker_silent" | "idle_stop" | undefined> = { one: "worker_silent", two: "idle_stop", three: "user" };
  record.entries = record.entries.map(entry => {
    const cause = causes[entry.payload.userMessageId];
    return { ...entry, state: "cancelled", cancelRequested: true, ...(cause ? { cancelCause: cause } : {}) };
  });
  const view = cloudPromptView(record, "ready");
  const label = (id: string) => {
    const presentation = view.presentations![id]!;
    return turnFooterStatusLabel({ status: presentation.status, stopReason: presentation.stopReason ?? null, stopCause: presentation.stopCause },
      presentation.stopReason ?? null);
  };
  expect(["one", "two", "three", "four"].map(label)).toEqual(["CLOUD COMPUTER STOPPED RESPONDING", "CLOUD COMPUTER WENT TO SLEEP",
    "STOPPED BY USER", "STOPPED BY USER"]);
});
it("adds a cause read after a native ending to that ending, and never to a turn that did not end cancelled", () => {
  const native = { startedAt: 1, endedAt: 5, status: "cancelled" as const, source: "native" as const, stopReason: "cancelled" as const };
  const ended = withCloudTurnPresentation(undefined, "one", native);
  expect(withCloudTurnPresentation(ended, "one", { ...native, source: "receipt", endedAt: 9, stopCause: "worker_silent" }).one)
    .toEqual({ ...native, stopCause: "worker_silent" });
  const completed = withCloudTurnPresentation(undefined, "one", { ...native, status: "completed", stopReason: "end_turn" });
  expect(withCloudTurnPresentation(completed, "one", { ...native, source: "receipt", stopCause: "worker_silent" })).toBe(completed);
});
it("waits on the cloud computer only while the running workspace has not begun its message, and only past the threshold", () => {
  const record = journal(), slot = { ...BLANK, cwd, agentId: "codex" };
  const at = (state: "queued" | "inboxed" | "dispatching", workspace = "ready") => {
    record.entries[0]!.state = state;
    const patched = { ...slot, ...cloudPromptSessionPatch(slot, cloudPromptView(record, workspace)) };
    const projected = projectCloudPromptSession(patched);
    return cloudPromptTurnActivity(projected, groupMessagesIntoTurns(projected.messages), 0);
  };
  expect(at("queued")).toMatchObject({ active: true, waitingSince: 1 });
  expect(at("inboxed")).toMatchObject({ active: true, waitingSince: 1 });
  expect(at("dispatching").waitingSince).toBeUndefined();
  expect(at("queued", "waking").waitingSince).toBeUndefined();
  expect(cloudComputerWaitDue(1, 1 + CLOUD_COMPUTER_WAIT_MS - 1)).toBe(false);
  expect(cloudComputerWaitDue(1, 1 + CLOUD_COMPUTER_WAIT_MS)).toBe(true);
});

it("names a new cloud chat once the control plane accepts its first prompt, while the workspace still starts", () => {
  const slot = { ...BLANK, cwd, agentId: "codex", status: "reconnecting" as const }, record = journal();
  const candidate = () => {
    const view = cloudPromptView(record, "provisioning");
    const visible = projectCloudPromptSession({ ...slot, ...cloudPromptSessionPatch(slot, view) });
    expect(visible.messages[0]).toMatchObject({ id: "one", queued: true });
    return settledFirstPromptForTitle({ status: visible.status, messages: visible.messages,
      accepted: id => cloudPromptAccepted(visible.cloudOutbox, id) });
  };
  // Saved on this Mac only: no receipt, no title yet.
  expect(candidate()).toBeNull();
  record.entries[0]!.receipt = { workspaceId: "22222222-2222-4222-8222-222222222222", chatId: "chat", userMessageId: "one",
    sequence: "1", epoch: "1", acceptedAt: "2026-12-16T00:00:00.000Z", workspaceState: "creating" };
  expect(candidate()).toEqual({ messageId: "one", prompt: "one" });
  for (const state of ["failed", "cancelled", "interrupted"] as const) {
    record.entries[0]!.state = state;
    expect(cloudPromptAccepted(cloudPromptView(record, "provisioning"), "one")).toBe(false);
  }
});
it("leaves a stopped queue marked as stopped while its messages still wait in the app", () => {
  const waiting = { id: "waiting", kind: "text" as const, role: "user" as const, text: "waiting", createdAt: 1, queued: true };
  const view = cloudPromptView(journal(), "ready");
  const after = (messages: AgentSessionState["messages"]) => {
    const slot: AgentSessionState = { ...BLANK, cwd, agentId: "codex", status: "ready", queuePaused: true, queuePauseReason: "stop", messages };
    const { queuePaused, queuePauseReason } = { ...slot, ...cloudPromptSessionPatch(slot, view) };
    return [queuePaused, queuePauseReason];
  };
  expect([after([waiting]), after([])]).toEqual([[true, "stop"], [false, undefined]]);
});

it.each(["completed", "failed", "cancelled", "interrupted"] as const)("keeps a cut %s prompt and an undone replacement out of the restored cloud transcript while a later send waits", state => {
  const record = journal();
  record.entries[0]!.state = state;
  record.entries.push({ ...record.entries[0]!, order: 2, state: "cancelled",
    payload: { ...record.entries[0]!.payload, userMessageId: "edit-v1-example" } });
  const slot = { ...BLANK, cwd, transcriptState: "resident" as const, transcriptHistoryState: { revision: 2 },
    cloudOutbox: cloudPromptView(record, "ready") };
  expect(projectCloudPromptSession(slot).messages.map(row => row.id)).toEqual(["two"]);
});

it("offers take-back only for a waiting sender, without moving a steer or the working head", () => {
  const record = journal(), [head, follow] = record.entries;
  head.state = "accepted";
  follow.takeBack = "available";
  for (const agent of ["codex", "claude", "cursor"] as const) {
    follow.payload.agentId = agent;
    follow.payload.mode = "steer";
    const legacy = cloudPromptView(record, "busy");
    expect(cloudPromptView(record, "busy", legacy, true)).toBe(legacy);
    expect(legacy.rows[1].queuedEditable).not.toBe(true);
  }
  follow.payload.mode = "prompt";
  expect(cloudPromptView(record, "busy").rows[1].queued).toBeUndefined();
  const view = cloudPromptView(record, "busy", undefined, true);
  expect(view.rows[0].queued).toBeUndefined();
  expect(view.rows[1]).toMatchObject({ queued: true, queuedEditable: true, cloudWaiting: true, queuedDelivery: "sending" });
  follow.takeBack = undefined;
  expect(cloudPromptView(record, "busy", view, true).rows[1].queuedEditable).toBe(false);
  follow.takeBack = "withdrawn"; follow.state = "cancelled";
  expect(cloudPromptView(record, "busy", view, true).rows.map(row => row.id)).toEqual(["one"]);
});

it("keeps the first ready prompt in the transcript and offers Edit while starting", () => {
  const record = journal();
  record.entries[0].takeBack = "available";
  expect(cloudPromptView(record, "ready", undefined, true).rows[0].queued).toBeUndefined();
  expect(cloudPromptView(record, "starting", undefined, true).rows[0].queuedEditable).toBe(true);
});
