// The owner's half of the live two-person run, in the window's own commands.
// live-shared-host.ts is the shared computer, its member and an outsider.
import { randomUUID } from "node:crypto";
import type { RemoteWorkspaceAccess, RemoteChatQueue } from "@zeros/protocol/remote-authority";
import type { RemoteHostEvent } from "../../../src/engine/host/adapter";
import type { RemoteCallResult } from "../controller";
import type { RemoteHostView, RemoteHostsEvent } from "../service";
import { before, handover, pause as pauseFor, type Confirmed } from "./relay-journey-handover";
import { CUES, OWNER_STEPS, type OwnerInvited } from "./live-shared-handover";
import type { Hands, Press, Sight } from "./live-shared-window";
import { EDITED, promptFor } from "./scripted-opencode-model";

export interface Window {
  events: RemoteHostsEvent[];
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}
/** How the person at the window answers the system's question, and what it said. */
export interface Questions { refresh?(): Promise<void>; answer(choice: "Cancel" | "Allow"): void; asked(): { message: string; detail: string; buttons: string[] }[] }

export class Failed extends Error {}
export const answered = <T>(reply: RemoteCallResult, what: string): T => {
  if (!reply.ok) throw new Failed(`${what}: ${reply.error?.code ?? reply.reason ?? "refused"}`);
  return reply.result as T;
};
export const refusal = (reply: RemoteCallResult) => reply.ok ? "allowed" : reply.error?.code ?? reply.reason ?? "refused";

export function clock(signal: AbortSignal) {
  const pause = (ms: number) => pauseFor(ms, signal);
  return { pause, async until<T>(check: () => T | Promise<T>, ms: number, what: string): Promise<NonNullable<T>> {
    for (const end = Date.now() + ms; ; await pause(150)) {
      const value = await check();
      if (value) return value;
      signal.throwIfAborted();
      if (Date.now() > end) throw new Failed(what);
    }
  } };
}

/** One paired computer, by the commands a window sends. */
export function hostIn(window: Window, hostId: string, signal: AbortSignal) {
  const { pause, until } = clock(signal);
  const at = (workspaceId: string) => ({ kind: "workspace" as const, hostId, workspaceId });
  const operate = (operation: string, workspaceId: string | null, params: object = {}, repositoryId = "") =>
    window.invoke<RemoteCallResult & { operationId?: string }>("remote_hosts_operate",
      { hostId, operation, destination: workspaceId ? at(workspaceId) : { kind: "repository", hostId, repositoryId }, params });
  const read = (operation: string, workspaceId?: string, params: object = {}) =>
    window.invoke<RemoteCallResult>("remote_hosts_read", { hostId, operation, ...(workspaceId && { destination: at(workspaceId) }), params });
  const view = async () => (await window.invoke<{ hosts: RemoteHostView[] }>("remote_hosts_list")).hosts.find(host => host.hostId === hostId);
  return {
    hostId, operate, read, view,
    events: () => window.events.flatMap(event => event.kind === "event" && event.hostId === hostId ? [event.event as RemoteHostEvent] : []),
    /** Relay limits how often one pass may dial. */
    async connected(ms = 60_000) {
      let last = "nothing";
      for (const end = Date.now() + ms; ; await pause(3_000)) {
        const reply = await window.invoke<RemoteCallResult>("remote_hosts_connect", { hostId });
        if (reply.ok) return;
        last = refusal(reply);
        if (Date.now() > end) throw new Failed(`Not connected: ${last}`);
      }
    },
    /** Why it may not connect. A dial that never reached the computer says nothing, so it is made again. */
    refusedAs: () => until(async () => {
      const told = refusal(await window.invoke<RemoteCallResult>("remote_hosts_connect", { hostId }));
      if (told === "not-connected") await pause(3_000);
      return told !== "not-connected" && told;
    }, 45_000, "The computer never answered."),
    async listed() { return answered<{ workspaces: { workspaceId: string }[] }>(await read("workspace.list"), "No list").workspaces.map(row => row.workspaceId).sort(); },
    access: async (workspaceId: string) => answered<RemoteWorkspaceAccess>(await read("workspace.access", workspaceId), "No access"),
    /** Writes one new file and commits it with `also`, as the app does. */
    async commit(workspaceId: string, path: string, text: string, message: string, also: string[] = []) {
      answered(await operate("checkout.create", workspaceId, { path, text }), `${path} was not written`);
      answered(await operate("git.stage", workspaceId, { paths: [path, ...also] }), `${path} was not staged`);
      const { indexFingerprint } = answered<{ indexFingerprint: string }>(await read("git.status", workspaceId), "No status");
      return answered<{ sha: string }>(await operate("git.commit", workspaceId, { message, expectedIndexFingerprint: indexFingerprint }), "Not committed").sha;
    },
  };
}

/** Pairs with one invitation. `confirmed` hands the shown code to the person at the other computer. */
export async function pair(window: Window, { invitation, name, signal, confirmed, approvedWithin }: {
  invitation: OwnerInvited["invitation"]; name: string; signal: AbortSignal; confirmed(code: string): void; approvedWithin: number;
}) {
  const { pause, until } = clock(signal);
  let pairingId: string | undefined;
  const reached = (wanted: string, ms: number) => until(() => {
    const progress = window.events.flatMap(event => event.kind === "pairing" && event.pairingId === pairingId ? [event.progress] : []);
    const failed = progress.find(at => at.step === "failed");
    if (failed?.step === "failed") throw new Failed(`Pairing failed: ${failed.reason}`);
    return progress.find(at => at.step === wanted);
  }, ms, `The app never reached "${wanted}".`);
  for (let attempt = 1; ; attempt++) try {
    const asked = await window.invoke<RemoteCallResult & { pairingId?: string }>("remote_hosts_pair",
      { carrier: "relay", controllerName: name, invitation, source: "copied-text", label: name });
    answered(asked, "The app did not start pairing");
    pairingId = asked.pairingId;
    const shown = await reached("confirm-code", 20_000);
    if (shown.step !== "confirm-code") throw new Failed("The app showed no code.");
    confirmed(shown.code.code);
    break;
  } catch (error) {
    signal.throwIfAborted();
    if (attempt === 4) throw error;
    await pause(3_000);
  }
  answered(await window.invoke<RemoteCallResult>("remote_hosts_pair_answer", { pairingId, go: true }), "The app did not confirm the code");
  await reached("approved", approvedWithin);
}

export interface OwnerResult {
  ok: boolean; step: string; reason?: string; seconds: Record<string, number>; checks: Record<string, boolean>;
  /** With hands at the window: what they saw and pressed there, or that this build has it nowhere. */
  window: Record<string, "done" | "not available">;
  /** What the system asked, word for word but for this run's own names. */
  questions: { message: string; detail: string; buttons: string[] }[];
  /** This run's own mark, to look for where it must not be. */
  planted: string;
}

/** Everything the organization's owner does at the window. It never throws. */
export async function ownerJourney(window: Window, options: {
  handover: string; waitMs: number; questions: Questions; say(line: string): void;
  /** Eyes and hands at the window, in a build that has these screens. Without them its commands are sent directly. */
  hands?: Hands;
}): Promise<OwnerResult> {
  const files = handover(options.handover), { say, questions } = options;
  const result: OwnerResult = { ok: false, step: OWNER_STEPS[0], seconds: {}, checks: {}, window: {}, questions: [], planted: "" };
  let began = Date.now();
  const step = (name: (typeof OWNER_STEPS)[number]) => {
    result.step = name;
    result.seconds[name] = Math.round((Date.now() - began) / 100) / 10;
    say(`${name} (${result.seconds[name]}s)`);
  };
  const check = (name: string, ok: boolean, otherwise = `Not as expected: ${name}`) => {
    result.checks[name] = ok;
    if (!ok) throw new Failed(otherwise);
  };
  /** False where there are no hands, or no such button. */
  const press = async (button: Press) => {
    const pressed = await options.hands?.press(button);
    if (pressed !== undefined) result.window[`press ${button}`] = pressed ? "done" : "not available";
    return pressed === true;
  };
  const sees = async (sight: Sight, expected: { name: string; text: string }) => {
    const seen = await options.hands?.sees(sight, expected);
    if (seen !== undefined) result.window[sight] = seen ? "done" : "not available";
  };
  try {
    say(OWNER_STEPS[0]);
    const late = new AbortController(), waited = setTimeout(() => late.abort(new Failed("No invitation arrived.")), options.waitMs);
    const invited = await files.take<OwnerInvited>("invitation-a.json", late.signal, say).finally(() => clearTimeout(waited));
    began = Date.now();
    result.planted = invited.planted;
    const closed = new AbortController();
    const closing = setTimeout(() => closed.abort(new Failed("The window closed first.")), Math.max(0, invited.until - 30_000 - began));
    try { await before(closed.signal, journey(invited, closed.signal)); } finally { clearTimeout(closing); }
    step("done");
    result.ok = true;
  } catch (error) {
    result.reason = error instanceof Failed ? error.message : `Unexpected failure: ${String(error).split("\n")[0]!.slice(0, 200)}`;
    say(`stopped at "${result.step}": ${result.reason}`);
  } finally { files.discard("code-a.json"); }
  result.questions = questions.asked().map(({ message, detail, buttons }) => ({ message, detail: result.planted ? detail.replaceAll(result.planted, "[planted]") : detail, buttons }));
  return result;

  async function journey({ invitation, repositoryId, planted, member: peer }: OwnerInvited, signal: AbortSignal) {
    const { until } = clock(signal), { hostId } = invitation, host = hostIn(window, hostId, signal);
    step("pair");
    await pair(window, { invitation, name: "Shared computer", signal, approvedWithin: 10 * 60_000, confirmed(code) {
      files.write("code-a.json", { code } satisfies Confirmed);
      say("code-a.json is ready");
      step("wait for approval");
    } });
    step("connect");
    await host.connected();

    step("create a private workspace");
    const { workspaceId } = answered<{ workspaceId: string }>(await host.operate("workspace.create", null, {}, repositoryId), "No workspace");
    answered(await host.operate("checkout.create", workspaceId, { path: "private.txt", text: `${planted} private` }), "private.txt was not written");
    step("see nothing of the member's");
    check("only the owner's own workspace is listed", JSON.stringify(await host.listed()) === JSON.stringify([workspaceId]));
    const guessed = await host.read("workspace.get", peer.workspaceId), missing = await host.read("workspace.get", randomUUID());
    check("a guessed workspace is like one that doesn't exist", !guessed.ok && JSON.stringify(guessed) === JSON.stringify(missing));

    step("share");
    const { sharing } = await host.access(workspaceId);
    answered(await host.operate("checkout.create", workspaceId, { path: CUES.sharing, text: "now\n" }), "No note");
    answered(await host.operate("workspace.share", workspaceId, { visibility: "shared", accounts: [peer.accountId], expectedRevision: sharing!.revision }), "Not shared");
    check("the workspace is shared with the member", (await host.access(workspaceId)).sharing!.sharedWith.map(person => person.accountId).join() === peer.accountId);

    step("start a turn");
    const chatId = randomUUID();
    answered(await host.operate("chats.upsert", workspaceId, { chat: { chatId, title: `${planted} chat`, agentId: "opencode" } }), "No chat");
    const mine = answered<{ state: string; turnId: string }>(await host.operate("AGENT_PROMPT", workspaceId, { chatId, prompt: promptFor("cancel") }), "The prompt was refused");
    if (mine.state !== "started") throw new Failed("The owner's prompt did not start.");
    const inChat = () => host.events().filter(event => "chatId" in event && event.chatId === chatId);
    await until(() => inChat().find(event => event.kind === "permission" && event.turnId === mine.turnId), 60_000, "The agent did not ask.");

    step("see the member's waiting message");
    const message = (state: string) => inChat().find(event => event.kind === "message" && event.state === state && event.sender.accountId === peer.accountId);
    const waiting = await until(() => message("queued"), 60_000, "The member's message never came.");
    const queue = async () => answered<RemoteChatQueue>(await host.read("chats.queue", workspaceId, { chatId }), "No queue");
    check("the waiting message carries the member's name", waiting.kind === "message" && !!waiting.sender.name && waiting.text === promptFor("allow"));
    const { waiting: rows } = await queue();
    check("one message waits, and it is the member's", rows.length === 1 && rows[0]!.sender.accountId === peer.accountId && !!rows[0]!.sender.name);
    const theirs = { name: waiting.kind === "message" ? waiting.sender.name ?? "" : "", text: promptFor("allow") };
    await options.hands?.open(`${planted} chat`);
    await sees("the member's waiting message", theirs);

    step("stop and see the pause");
    if (!await press("Stop")) answered(await host.operate("AGENT_CANCEL", workspaceId, { chatId, turnId: mine.turnId }), "Not stopped");
    await until(() => inChat().find(event => event.kind === "done" && event.turnId === mine.turnId && event.stopReason === "cancelled"), 30_000, "The turn did not end.");
    await until(() => inChat().find(event => event.kind === "queue" && event.paused?.reason === "stopped"), 15_000, "The window never heard the pause.");
    const paused = await queue();
    check("Stop keeps the member's message and pauses it", paused.paused?.reason === "stopped" && paused.waiting.length === 1 && !message("running"));
    await sees("the pause", theirs);

    step("resume and see the member's turn");
    if (!await press("Resume")) answered(await host.operate("AGENT_RESUME_QUEUE", workspaceId, { chatId }), "Not resumed");
    const running = await until(() => message("running"), 30_000, "The member's message never ran.");
    if (running.kind !== "message") throw new Failed("No message.");
    await sees("who sent the running message", theirs);
    const ended = await until(() => inChat().find(event => event.kind === "done" && event.turnId === running.turnId), 90_000, "The member's turn did not end.");
    check("the member's turn ran once and finished", ended.kind === "done" && ended.stopReason === "end_turn" &&
      inChat().filter(event => event.kind === "message" && event.state === "running" && event.operationId === running.operationId).length === 1);

    step("commit");
    // With nothing left uncommitted, the window offers Push.
    const sha = await host.commit(workspaceId, "owner.txt", `${planted} owner\n`, `${planted} owner's change`, [EDITED, "private.txt", CUES.sharing]);
    const log = async () => answered<{ commits: { sha: string }[] }>(await host.read("git.log", workspaceId), "No log").commits;
    const head = await until(async () => { const [first] = await log(); return first && first.sha !== sha && first.sha; }, 60_000, "The member never committed.");

    const { github } = await host.access(workspaceId);
    const asks = async (count: number) => { await questions.refresh?.(); return questions.asked().length === count; };
    /** What the button did not say, only the question tells: how GitHub answered is then on screen alone. */
    const push = async (count: number) => {
      if (!await press("Push")) return refusal(await host.operate("git.push", workspaceId, { project: github, expectedHead: head, expectedRemote: null }));
      await until(() => asks(count), 30_000, "The system never asked.");
      return null;
    };
    step("press Push and cancel");
    questions.answer("Cancel");
    const declined = await push(1);
    if (declined) check("Cancel pushes nothing", declined === "github-declined");
    await questions.refresh?.();
    check("the system asked once", questions.asked().length === 1);
    step("press Push and allow");
    questions.answer("Allow");
    const pushed = await push(2);
    if (!pushed) await sees("why the push stopped", theirs);
    else check("Allow asks GitHub, which this preview can't", pushed === "github-unavailable", `Push answered ${pushed}`);
    await questions.refresh?.();
    check("the system asked again after Cancel", questions.asked().length === 2);
    const after = await host.view();
    check("nobody is told they lost access", after?.connected === true && after.state === null);
    answered(await host.operate("checkout.create", workspaceId, { path: CUES.pushed, text: "now\n" }), "No note");

    step("see the member removed");
    const last = await until(() => inChat().find(event => event.kind === "message" && event.state === "running" &&
      event.sender.accountId === peer.accountId && event.operationId !== running.operationId), 60_000, "The member's last turn never began.");
    await until(() => last.kind === "message" && inChat().find(event => event.kind === "done" && event.turnId === last.turnId && event.stopReason === "cancelled"),
      60_000, "The member's turn did not end.");
    check("the member's turn ended when they were removed", true);
    check("the workspace is shared with nobody now", (await host.access(workspaceId)).sharing!.sharedWith.length === 0);
    check("the owner keeps their access", (await host.view())?.connected === true && (await host.listed()).includes(workspaceId));
    answered(await host.operate("checkout.create", workspaceId, { path: CUES.finished, text: "now\n" }), "No note");
  }
}
