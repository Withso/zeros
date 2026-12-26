import { z } from "zod";
import { agentEffortMissing, agentModelMissing, agentModelThere, type AgentHandover } from "@zeros/protocol/agent-handover";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { RemoteAgentUpdateSchema, remoteUpdateText, type RemoteAgentsList } from "@zeros/protocol/remote-agents";
import { automationAllowing, HostAutomationSchema, type HandoverWay } from "@zeros/protocol/remote-host-automation";
import type { RemoteDestination } from "@zeros/protocol/remote-host";
import {
  CLOUD, HANDOVER_START_MS, HANDOVER_STOPS, HandoverAnswerSchema, HandoverCancelSchema, handoverFrom, HandoverRequestSchema, type AgentHandoverDraft, type HandoverChat, type HandoverComputer, type HandoverRequest, type HandoverResults, type HandoverSent, type HandoverStopped,
} from "../../shared/agent-handover";
import { AGENT_HANDOVER_ENDS } from "@zeros/protocol/agent-handover-server";
import { HANDED_WORK_READS } from "../../shared/agent-handout";

import { HandoverRefused, type CloudHandovers } from "./cloud-handovers";

type Reply = { ok: true; result?: unknown; operationId?: string } | { ok: false; reason?: string; error?: { code: string; message: string }; operationId?: string };
/** The connected computers, as far as an agent's work needs them. Every call goes as the person who is signed in. */
export interface HandoverHosts {
  list(): { hostId: string; name: string; online: boolean; repositories: Record<string, readonly string[]>; labels: Record<string, string> }[];
  /** Whether it has the operations: an older one has none, and gets no work. Null: it can't be read now. */
  takes(hostId: string): Promise<boolean | null>;
  /** The same for work that this app only carries for another computer, which an older one can't tell from its own. */
  carries(hostId: string): Promise<boolean | null>;
  /** Whether it finds a model that an agent named with or without the mark for a long context. An older one knows only its own ID. */
  findsModels(hostId: string): Promise<boolean | null>;
  operate(hostId: string, operation: string, destination: RemoteDestination, params: unknown): Promise<Reply>;
  read(hostId: string, operation: string, destination: RemoteDestination | undefined, params: Record<string, unknown>): Promise<Reply>;
  pending(hostId: string): Promise<Reply>;
  /** What the computer recorded for an operation that got no answer. */
  status(hostId: string, operationId: string): Promise<Reply>;
}
type Person = { accountId: string; name: string | null };
/** Work that this app only carries for an agent on another computer: whether that one is the person's own, the computers it may know
 * of, and Cloud where it can reach it, for one organization alone when it belongs to that one. */
export interface Carried { own: boolean; may(hostId: string): boolean; cloud?: { organization: string | null } | undefined }
type Answered = { ok: true; result: z.infer<typeof HandoverAnswerSchema> } | Extract<Reply, { ok: false }>;

const MAX_PENDING = 16;
/** Everything else says that it didn't begin. */
const UNCERTAIN: ReadonlySet<string | undefined> = new Set(["uncertain", "outcome-unknown", "invalid-response", undefined]);
/** What it says to a question that it doesn't know. */
const OLDER: ReadonlySet<string | undefined> = new Set(["not-available", "unknown-operation"]);
/** It can be asked again in a moment. */
const AWAY: ReadonlySet<string | undefined> = new Set(["not-connected", "revalidating", "uncertain", "superseded"]);
/** One computer that doesn't answer never holds back the list of all, which an agent on a computer gets within HANDOUT_LIMITS.placesMs. */
const ROW_MS = 5_000, CLOUD_ROW_MS = 10_000;
/** Before a chat goes on by itself, Zeros is asked whether it still may, if it hasn't been heard for that long. */
const HEARD_MS = 5 * 60_000, ASKED_MS = 4_000;
const NO_ANSWER = "It didn't answer just now. Try again in a moment.";
const AGAIN_MS = 1_000, QUIET_MS = 60_000, CLOUD_AGAIN_MS = 10 * 60_000, CLOUD_LOST_MS = 60_000;
const recorded = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["unconfirmed", "accepted", "unknown"]) }), z.object({ state: z.literal("succeeded"), result: HandoverAnswerSchema }),
  z.object({ state: z.literal("failed"), error: z.object({ code: z.string(), message: z.string() }) }),
]);
const entries = z.object({ entries: z.array(z.object({ seq: z.number(), turnId: z.string(), recordedAt: z.number(), kind: z.string(), text: z.string().optional(), update: z.unknown().optional(), stopReason: z.string().optional() })), hasOlder: z.boolean().optional() });
/** How often one reading asks for older entries. A computer gives 200 at once, about twenty seconds of an agent that writes. */
const WINDOWS = 10;

/** What "Always allow" would keep on that computer for this project, under the project's name. Null where it wouldn't count: a chat
 * with full access always asks, and a chat that is there already may be in any project. */
export async function handoverAlways(hosts: Pick<HandoverHosts, "read" | "operate">, { to }: Pick<AgentHandover, "to">, way: HandoverWay): Promise<{ name: string; save(): Promise<void> } | null> {
  if (to.kind !== "new-chat" || to.at.at !== "computer" || to.mode === "full") return null;
  const { computerId: hostId } = to.at, place = { kind: "host", hostId } as const, reply = await hosts.read(hostId, "hostAutomation.show", place, { repositoryId: to.projectId }).catch(() => null);
  const shown = reply?.ok ? HostAutomationSchema.safeParse(reply.result).data : undefined, project = shown?.repository;
  const setting = project && automationAllowing(shown!, project.projectId, way);
  return setting ? { name: project.name, save: async () => { await hosts.operate(hostId, "hostAutomation.set", place, { setting }).catch(() => undefined); } } : null;
}

async function within<T>(ms: number, answer: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([answer, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); })]); }
  finally { clearTimeout(timer); }
}

export class AgentHandoverControl {
  private pending = 0;
  private readonly open = new Map<string, AbortController>();
  private reach: { account: string | undefined; computers: boolean; askedAt: number; cloud: boolean } = { account: undefined, computers: false, askedAt: -Infinity, cloud: false };

  constructor(private readonly deps: {
    hosts: HandoverHosts; cloud: Pick<CloudHandovers, "row" | "deliver" | "read" | "stop">;
    /** Whether main has read that this person may use other places. Zeros' server hears nothing from anybody else's app. */
    entitled(): boolean; person(): Person | null; computerId(accountId: string): string; write(line: string): boolean;
    /** Tells the engine whether there is any other place, and whether a chat here goes on by itself when its work there is over. */
    any(any: boolean, results: boolean): void;
  }) {}

  /** An agent hears of other places only where there is one: a computer, or Cloud. `computers`: whether there is one. Null: nobody is admitted. */
  async reaches(computers: boolean | null): Promise<void> {
    const account = computers === null ? undefined : this.deps.person()?.accountId;
    if (this.reach.account !== account) this.reach = { account, computers: false, askedAt: -Infinity, cloud: false };
    const { reach } = this;
    reach.computers = computers === true;
    this.tell();
    if (!account || !this.deps.entitled() || reach.cloud || Date.now() - reach.askedAt < CLOUD_AGAIN_MS) return;
    reach.askedAt = Date.now();
    const row = await this.deps.cloud.row().catch(() => undefined);
    if (this.reach !== reach) return;
    // No answer is no no: somebody without a computer has no other event after which the app would ask again.
    if (row === undefined) return void setTimeout(() => { reach.askedAt = -Infinity; if (this.reach === reach) void this.reaches(reach.computers); }, CLOUD_LOST_MS).unref?.();
    reach.cloud = !!row && row.takesWork !== "no";
    if (reach.cloud) this.tell();
  }

  /** Zeros' server said so. Without a word from it, a chat goes on. */
  results(on: boolean): void {
    this.heardAt = Date.now();
    if (on === this.goOn) return;
    this.goOn = on;
    this.tell();
  }
  private goOn = true;
  private heardAt = -Infinity;
  /** For work on a computer nothing else asks Zeros. */
  async mayGoOn(): Promise<boolean> {
    if (this.deps.entitled() && Date.now() - this.heardAt >= HEARD_MS) await this.deps.cloud.row({}, ASKED_MS).catch(() => null);
    return this.goOn;
  }
  private tell(): void {
    const { account, computers, cloud } = this.reach, any = !!account && (computers || cloud);
    this.deps.any(any, any && this.goOn);
  }

  async receive(raw: unknown): Promise<void> {
    const cancelled = HandoverCancelSchema.safeParse(raw).data;
    if (cancelled) return this.open.get(cancelled.requestId)?.abort();
    const parsed = HandoverRequestSchema.safeParse(raw);
    if (!parsed.success) {
      const requestId = z.object({ requestId: z.uuid() }).safeParse(raw);
      if (requestId.success) this.reply(requestId.data.requestId, { refused: "That request isn't possible." });
      return;
    }
    const request = parsed.data, person = this.deps.person();
    if (!person) return this.reply(request.requestId, { refused: "Sign in to Zeros to hand work to another computer." });
    // One that Zeros' server holds costs nothing meanwhile, and would only keep the others from asking.
    const held = request.action === "read" && request.hostId === CLOUD && request.known !== undefined, stop = new AbortController();
    if (!held && this.pending >= MAX_PENDING) return this.reply(request.requestId, { refused: "Too many requests to other computers at once. Try again in a moment." });
    if (!held) this.pending += 1;
    this.open.set(request.requestId, stop);
    try {
      const data = await this.run(request, person, stop.signal);
      // What was asked under one account is never told to another.
      const same = this.deps.person()?.accountId === person.accountId;
      this.reply(request.requestId, same ? { data } : { refused: "The signed-in account changed meanwhile." });
    } catch (error) {
      this.reply(request.requestId, { refused: error instanceof HandoverRefused ? error.message : "The other computer couldn't be asked." });
    } finally { this.open.delete(request.requestId); if (!held) this.pending -= 1; }
  }

  private get cloud() {
    if (!this.deps.entitled()) throw new HandoverRefused("This account can't hand work to Cloud yet.");
    return this.deps.cloud;
  }

  private reply(requestId: string, answer: { data?: unknown; refused?: string }): void {
    const line = (body: object) => this.deps.write(`${JSON.stringify({ type: "host.handover.response", requestId, ...body })}\n`);
    // One that the pipe can't carry would leave the agent waiting for nothing.
    try { if (!line(answer)) line({ refused: "The other computer's answer is too long." }); }
    catch { /* The engine is gone, and its question with it. */ }
  }

  private async run(request: HandoverRequest, person: Person, signal: AbortSignal): Promise<HandoverResults[keyof HandoverResults]> {
    switch (request.action) {
      case "computers": return this.computers();
      case "results": return this.mayGoOn();
      case "send": return this.send(request.draft, request.agreed, request.always === true, person);
      case "read": return request.hostId === CLOUD ? this.cloud.read(request, request.messages, { computer: this.deps.computerId(person.accountId) }, { known: request.known, after: request.after, signal }) : this.read(request);
      // Cloud ends all that a chat does at once.
      case "stop": return request.hostId === CLOUD ? this.cloud.stop(request.handoverIds[0]!, { computer: this.deps.computerId(person.accountId) }) : this.stop(request.hostId, request.handoverIds, person);
    }
  }

  /** A computer ends one piece of work. What waits behind another would start right after it, so the newest goes first. */
  private async stop(hostId: string, handoverIds: readonly string[], { accountId }: Person): Promise<HandoverStopped> {
    const host = this.deps.hosts.list().find(row => row.hostId === hostId);
    if (!host) throw new HandoverRefused("That computer isn't in the list. Read computer.list again.");
    const said = new Set<HandoverStopped["result"]>(), runs = "The work there may still be running.";
    if (!host.online) throw new HandoverRefused(`${host.name} isn't connected right now. ${runs}`);
    for (const handoverId of handoverIds) {
      const reply = await this.deps.hosts.read(hostId, "agent.handoverStop", { kind: "host", hostId }, { handoverId, from: this.deps.computerId(accountId) }).catch(() => null);
      if (reply && !reply.ok && OLDER.has(reply.reason)) throw new HandoverRefused(`${host.name} needs a newer Zeros before an agent elsewhere can stop work there. ${runs}`);
      const read = reply?.ok ? HANDED_WORK_READS["agent.handoverStop"].result.safeParse(reply.result).data : undefined;
      if (!read) throw new HandoverRefused(`${host.name} didn't answer. ${runs}`);
      // Null: it never got this one.
      if (read.stop) said.add(read.stop);
    }
    return { result: HANDOVER_STOPS.find(result => said.has(result)) ?? "over" };
  }

  /** Every place where the person's agents could hand work to. `carried`: as an agent on another computer finds them, whose work
   * this app only carries, and only those that it may know of. */
  async computers(carried?: Carried): Promise<HandoverComputer[]> {
    const wanted = this.deps.entitled() && (!carried || carried.cloud);
    const [computers, cloud] = await Promise.all([this.hosts(carried), wanted ? this.deps.cloud.row(carried ? { organization: carried.cloud!.organization } : { own: true }, CLOUD_ROW_MS)
      .catch((): HandoverComputer => ({ computer: CLOUD, name: "Cloud", online: true, takesWork: "no", repositories: [], agents: [], note: NO_ANSWER })) : null]);
    return cloud ? [...computers, cloud] : computers;
  }

  /** Cloud for a computer whose agent follows its work there. Null for an account that doesn't have it. */
  carriedCloud(): Pick<CloudHandovers, "read" | "stop"> | null { return this.deps.entitled() ? this.deps.cloud : null; }

  private hosts(carried?: Carried): Promise<HandoverComputer[]> {
    return Promise.all(this.deps.hosts.list().filter(({ hostId }) => !carried || carried.may(hostId)).map(async ({ hostId, name, online, repositories, labels }) => {
      const usable = Object.entries(repositories).filter(([, may]) => may.includes("run-agent") && may.includes("read"));
      const read = online ? await within(ROW_MS, Promise.all([
        this.deps.hosts[carried ? "carries" : "takes"](hostId).catch(() => null),
        this.deps.hosts.read(hostId, "agents.list", undefined, {}).catch(() => null),
        this.deps.hosts.read(hostId, "hostAutomation.show", { kind: "host", hostId }, {}).catch(() => null),
      ])) : [false, null, null] as const, [takes, agents, automation] = read ?? [null, null, null];
      const chosen = automation?.ok ? HostAutomationSchema.safeParse(automation.result).data : undefined, setting = chosen?.setting;
      const off = chosen?.administrator === "disabled" || setting?.agents === "disabled";
      const always = setting?.agents === "always" && (!carried || (carried.own && setting.computers)) && chosen!.projects.every(row => setting.projects.some(({ projectId, revision }) => projectId === row.projectId && revision === row.revision));
      return {
        computer: hostId, name, online,
        // "yes" only where nothing would ask. What this says is a hint: the computer decides about each piece of work.
        takesWork: !takes || !usable.length || off ? "no" as const : always ? "yes" as const : "asks" as const,
        repositories: usable.map(([repository, may]) => ({ repository, name: labels[repository] ?? repository, newWorkspaces: may.includes("create-workspace") })),
        agents: agents?.ok ? (agents.result as RemoteAgentsList).agents.filter(row => row.allowed && !row.unavailable.length).map(row => row.provider) : [],
        ...(online && takes === null && { note: NO_ANSWER }),
      };
    }));
  }

  private async send(draft: AgentHandoverDraft, agreed: boolean, always: boolean, person: Person): Promise<HandoverSent> {
    const handover = handoverFrom(draft, person, this.deps.computerId(person.accountId));
    if (!handover) return { state: "failed", message: "That work can't be handed over like this." };
    // Before the work: the next piece may follow at once. If it can't be kept, that computer asks again.
    if (agreed && always) {
      await (await handoverAlways(this.deps.hosts, handover, "app"))?.save();
    }
    const sent = await this.deliver(handover, agreed, undefined, always);
    const allowed = sent.state === "ask" ? await handoverAlways(this.deps.hosts, handover, "app") : null;
    return allowed ? { ...sent, always: allowed.name } as HandoverSent : sent;
  }

  async deliver(handover: AgentHandover, agreed: boolean, by?: Omit<Carried, "may">, always = false): Promise<HandoverSent> {
    const carried = by && { own: by.own };
    const { to } = handover, goal = to.kind === "chat" ? to.chat : to.at, failed = (message: string) => ({ state: "failed" as const, message });
    if (goal.at === "cloud") {
      if (!by) return this.cloud.deliver(handover, agreed, { own: true, always });
      // Whoever asks from an organization's computer may reach that one's places alone.
      return by.cloud && this.deps.entitled() ? this.deps.cloud.deliver(handover, agreed, { organization: by.cloud.organization }) : failed("This account can't hand work to Cloud yet.");
    }
    const host = goal.at === "computer" ? this.deps.hosts.list().find(row => row.hostId === goal.computerId) : undefined;
    if (!host) return failed("That computer isn't in the list. Read computer.list again.");
    const { hostId, name } = host, offline = failed(`${name} isn't connected right now.`);
    if (!host.online) return offline;
    const takes = await this.deps.hosts[carried ? "carries" : "takes"](hostId).catch(() => null);
    if (!takes) return failed(takes === null ? `${name} didn't answer. Nothing was started there.` : `${name} needs a newer Zeros before it can take work from agents.`);
    const workspaceId = to.kind === "chat" ? to.chat.workspaceId : to.workspace.kind === "existing" ? to.workspace.workspaceId : null;
    const [operation, destination] = workspaceId !== null ? ["agent.handover", { kind: "workspace" as const, hostId, workspaceId }]
      : ["agent.handoverApart", { kind: "repository" as const, hostId, repositoryId: (to as { projectId: string }).projectId }];
    let model: string | undefined;
    // An older computer would take its default for a model that it doesn't have, whatever the person had agreed to. For what it
    // refuses by itself, only this app can say what there is instead.
    if (!agreed && to.kind === "new-chat" && (to.model || to.effort)) {
      const list = await this.deps.hosts.read(hostId, "agents.list", undefined, { models: true }).catch(() => null);
      const has = (list?.ok && (list.result as RemoteAgentsList).agents.find(row => row.provider === to.provider)?.models) || [];
      const agent = AGENT_PROVIDERS[to.provider].name, ids = has.map(({ id }) => id), own = to.model && agentModelThere(to.model, ids), there = has.find(({ id }) => id === own), efforts = there?.efforts ?? [];
      model = there?.name;
      if (to.model && has.length && (!there || (own !== to.model && !await this.deps.hosts.findsModels(hostId).catch(() => null)))) return failed(agentModelMissing(agent, `on ${name}`, to.model, ids));
      if (to.effort && (there || !to.model) && !efforts.includes(to.effort)) return failed(agentEffortMissing(agent, `on ${name}`, to.model, to.effort, efforts));
    }
    const ask = async (yes: boolean): Promise<Answered> => {
      const reply = await this.deps.hosts.operate(hostId, operation, destination, { handover, agreed: yes, ...(carried && { carried }) });
      if (!reply.ok) return reply;
      const result = HandoverAnswerSchema.safeParse(reply.result);
      return result.success ? { ok: true as const, result: result.data } : { ok: false as const, reason: "invalid-response" };
    };
    let reply: Answered = await ask(agreed);
    if (!reply.ok && UNCERTAIN.has(reply.reason)) {
      const known = await this.became(hostId, reply.operationId);
      if (known === "nothing") return failed(`${name} didn't get this work. Nothing was started there, so you can send it again under a new requestId.`);
      // It can look the work up by its number, also when it started anew meanwhile. Without the yes, asking again can't begin it.
      reply = known ?? await ask(false);
      if (!known && !reply.ok) return agreed ? { state: "unknown" } : failed(`${name} didn't answer. Nothing was started there.`);
      if (!known && agreed && reply.ok && !("chatId" in reply.result)) return { state: "unknown" };
    }
    if (!reply.ok) return reply.error ? failed(reply.error.message) : ["not-connected", "feature-off", "revalidating"].includes(reply.reason!) ? offline
      : failed(`${name} didn't take this work (${reply.reason}).`);
    const { result } = reply;
    return result.state === "refused" ? result : result.state === "ask" ? { ...result, computer: name, repository: to.kind === "chat" ? null : host.labels[to.projectId] ?? to.projectId, ...(model && { model }) }
      : { ...result, computer: name };
  }

  /** What became of a send that got no answer: a new workspace takes its time there, and a lost line often comes back. Null: it can't say. */
  private async became(hostId: string, operationId?: string): Promise<Answered | "nothing" | null> {
    const from = Date.now(); let heard = from, missing = false;
    while (operationId && Date.now() - from < HANDOVER_START_MS && Date.now() - heard < QUIET_MS) {
      await new Promise(resolve => setTimeout(resolve, Math.min(5 * AGAIN_MS, AGAIN_MS + (Date.now() - from) / 10)));
      const reply = await this.deps.hosts.status(hostId, operationId), status = reply.ok ? recorded.safeParse(reply.result).data : undefined;
      if (status?.state === "succeeded") return { ok: true, result: status.result };
      if (status?.state === "failed") return { ok: false, reason: "failed", error: status.error };
      if (status ? status.state === "unknown" : reply.ok || !AWAY.has(reply.reason)) return null;
      if (status) missing = status.state === "unconfirmed";
      if (status?.state === "accepted") heard = Date.now();
    }
    return missing ? "nothing" : null;
  }

  /** What that computer itself says of this work once the turn there has ended. It can go on, when something that it handed on may
   * still wake it. `nothing`: a person stopped it, or it never began. Null: it doesn't say, as an older one. */
  private async endOf(hostId: string, work: string): Promise<"goes-on" | "completed" | "failed" | "nothing" | null> {
    const from = this.deps.person();
    if (!from) return null;
    const reply = await this.deps.hosts.read(hostId, "agent.handoverState", { kind: "host", hostId }, { handoverId: work, from: this.deps.computerId(from.accountId), known: null, waitMs: 0 }).catch(() => null);
    const said = reply?.ok ? HANDED_WORK_READS["agent.handoverState"].result.safeParse(reply.result).data : undefined, state = said?.standing?.state;
    if (!said) return null;
    return !state ? "nothing" : !(AGENT_HANDOVER_ENDS as readonly string[]).includes(state) ? "goes-on" : state === "done" ? "completed" : state === "failed" ? "failed" : "nothing";
  }

  private async read({ hostId, workspaceId, chatId, messages: whole, after, work }: Extract<HandoverRequest, { action: "read" }>): Promise<HandoverChat> {
    const at = { kind: "workspace" as const, hostId, workspaceId }, { hosts } = this.deps;
    const window = async (from: { before?: number; limit?: number }) => {
      const reply = await hosts.read(hostId, "messages.window", at, { chatId, ...from });
      if (!reply.ok) throw new Error("Unavailable");
      return entries.parse(reply.result);
    };
    let cut = false;
    /** Back to `after`, or to where a turn begins, so that no answer comes without its first words. */
    const steps = async () => {
      let { entries: rows, hasOlder } = await window({});
      for (let left = WINDOWS; hasOlder; left -= 1) {
        const from = after ? (Number(after) >= rows[0]!.seq - 1 ? 0 : -1) : rows.findIndex(row => row.turnId !== rows[0]!.turnId);
        if (from >= 0) return rows.slice(from);
        if (left === 0) { cut = true; break; }
        const older = await window({ before: rows[0]!.seq });
        rows = [...older.entries, ...rows]; hasOlder = older.hasOlder;
      }
      return rows;
    };
    const [rows, queue, asks] = await Promise.all([whole ? steps() : window({ limit: 1 }).then(read => read.entries), hosts.read(hostId, "chats.queue", at, { chatId }), hosts.pending(hostId)]);
    if (!queue.ok || !asks.ok) throw new Error("Unavailable");
    const messages: HandoverChat["messages"] = [];
    // An agent's words come in pieces, and one message can go on after a tool. Pieces without its number end at whatever stands between them.
    const known = new Map<string, HandoverChat["messages"][number]>();
    let open: HandoverChat["messages"][number] | undefined;
    for (const { seq, turnId, kind, text, update, recordedAt } of whole ? rows : []) {
      if (kind === "gap") known.clear();
      const step = kind === "update" ? RemoteAgentUpdateSchema.safeParse(update).data : undefined, said = kind === "user" || kind === "text" ? text ?? "" : step ? remoteUpdateText(step) : null;
      if (said === null) { open = undefined; continue; }
      const key = step?.sessionUpdate === "agent_message_chunk" && step.messageId ? `${turnId}/${step.messageId}` : undefined;
      let message = key ? known.get(key) : kind === "user" ? undefined : open;
      if (message) message.text += said;
      else messages.push(message = { id: String(seq), role: kind === "user" ? "user" : "assistant", text: said, createdAt: recordedAt });
      if (key) known.set(key, message);
      open = key || kind === "user" ? undefined : message;
    }
    // Of a very long turn, the newest messages. The first of them may have begun earlier.
    if (cut && messages[0]?.role === "assistant") {
      messages.shift();
      if (!messages.length) throw new HandoverRefused("The other computer's answer is too long.");
    }
    const last = rows.at(-1), sent = (queue.result as { waiting: unknown[]; paused: unknown }), running = !!last && last.kind !== "done" && last.kind !== "gap";
    // One that ended with its computer, or in the middle, isn't done.
    const broken = last?.kind === "gap" || last?.stopReason === "failed" || last?.stopReason === "interrupted";
    const needs = (asks.result as { requests: { chatId: string; workspaceId: string }[] }).requests.some(ask => ask.chatId === chatId && ask.workspaceId === workspaceId);
    // What waits after a Stop hasn't ended either: it goes on once the person writes there.
    const waiting = !sent.waiting.length || (broken && sent.paused) ? undefined : needs || running ? "behind" as const : "first" as const;
    const end = !needs && !running && !waiting && work ? await this.endOf(hostId, work) : null, busy = running || !!waiting || end === "goes-on";
    const state = needs ? "needs_answer" as const : busy ? "working" as const : (end ? end === "failed" : broken) ? "error" as const : "idle" as const;
    const stopped = !needs && !busy && (end ? end === "nothing" : last?.stopReason === "cancelled");
    return { state, ...(waiting && { waiting }), ...(stopped && { stopped }), endedAt: needs || busy ? null : last?.recordedAt ?? null, revision: `${last?.seq ?? 0}:${sent.waiting.length}:${state}`, messages: after ? messages.filter(row => Number(row.id) > Number(after)) : messages };
  }
}
