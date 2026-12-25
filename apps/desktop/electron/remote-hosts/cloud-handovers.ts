import { z } from "zod";
import { AGENT_HANDOVER_REFUSALS, type AgentHandover, type AgentHandoverRefusal } from "@zeros/protocol/agent-handover";
import { REMOTE_AGENT_PROVIDERS } from "@zeros/protocol/remote-agents";
import { workspaceTextMessage } from "@zeros/protocol/workspace-tools";
import { CLOUD, HANDOVER_CHAT_STATES, HANDOVER_STOPS, type HandoverChat, type HandoverStopped, type HandoverComputer, type HandoverSent } from "../../shared/agent-handover";
import type { MachineRequest } from "./device-registration";

const ROOT = "/v1/cloud-v2/agent-handovers", NAME = "Cloud";
const NOTE = "Cloud starts from what is on GitHub. Work that is only on this computer isn't there: push it first, or put what is needed into the text.";
/** Making a workspace reads the repository at GitHub first. */
const SEND_MS = 60_000, HELD_MS = 40_000, FULL_MS = 3_000, AGAIN_MS = 2_000, SETTLED_MS = 60_000, PAGE = 100;
const uuid = z.uuid(), id = z.string().min(1).max(256);
const refusal = z.object({ error: z.object({ message: z.string().min(1) }) });
const answer = z.union([
  z.object({ state: z.literal("ask"), organization: z.object({ id: uuid, name: z.string(), personal: z.boolean() }), always: z.string().min(1).optional() }),
  z.object({ state: z.literal("refused"), reason: z.enum(Object.keys(AGENT_HANDOVER_REFUSALS) as [AgentHandoverRefusal]) }),
  z.object({ state: z.enum(["queued", "running", "started", "dropped"]), organizationId: uuid, workspaceId: uuid, chatId: uuid }),
]);
const places = z.object({ organizations: z.array(z.object({ id: uuid, name: z.string(), agents: z.array(z.string()), projects: z.array(z.object({ projectId: id, name: z.string(), always: z.boolean().default(false) })) })), results: z.literal(false).optional().catch(undefined) });
/** `endedAt`, and `stopped` for one that a person stopped: an older server doesn't say it. `results`: false while Zeros has switched off that a chat goes on by itself. */
const chatState = z.object({ state: z.enum(HANDOVER_CHAT_STATES), revision: z.string(), endedAt: z.number().nullable().optional(), stopped: z.literal(true).optional().catch(undefined), results: z.literal(false).optional().catch(undefined) });
const stopped = z.object({ result: z.enum(HANDOVER_STOPS) });
const messages = z.object({ data: z.array(z.object({ id: z.string(), content: z.unknown(), createdAt: z.string() })), hasMore: z.boolean() });

/** From an older server, or one where this is switched off. That says nothing about the work itself, which may still run. */
const noWay = (status: number, data: unknown) => status === 404 && [undefined, "Not found"].includes(refusal.safeParse(data).data?.error.message);
/** What an agent may read as it stands: the server's own words. `gone`: Cloud answered that it doesn't have it. */
export class HandoverRefused extends Error { constructor(message: string, readonly gone = false) { super(message); } }

/** Which computer's agent asks, and the organization that it belongs to. Zeros answers only for work from that computer. */
export interface CloudAsker { organization?: string | null | undefined; computer: string }
const asked = ({ organization, computer }: CloudAsker, query: Record<string, string> = {}) => new URLSearchParams({ ...query, ...(organization && { organization }), computer }).toString();

/** `own`: work from a chat on this Mac, which begins without a question where the person has chosen so. What the app only carries
 * for another computer always asks. `always`: with their yes, later work in that project begins without one too. */
export interface CloudTerms { organization?: string | null; own?: boolean; always?: boolean }

/** Cloud as a place for an agent's work. The server decides about each piece and knows what became of it. `organization`: an
 * organization's computer asks, and Zeros then answers for that organization alone. */
export class CloudHandovers {
  /** `results`: hears with each answer whether a chat may go on by itself when its work is over. Only an answer that says no switches it off. */
  constructor(private readonly request: MachineRequest, private readonly results?: (on: boolean) => void) {}

  /** Null where this person can't start work in Cloud. Rejects when it can't be asked now. */
  async row({ organization = null, own = false }: CloudTerms = {}, timeoutMs?: number): Promise<HandoverComputer | null> {
    const found = await this.places(organization, timeoutMs);
    if (!found.length) return null;
    // Two organizations can have a project of one name, and an agent has to tell them apart.
    const repositories = found.flatMap(({ name: owner, projects }) => projects.map(({ projectId, name }) => ({ repository: projectId, name: found.length > 1 ? `${name} (${owner})` : name, newWorkspaces: true })));
    const agents = REMOTE_AGENT_PROVIDERS.filter(provider => found.some(({ agents }) => agents.includes(provider)));
    const always = own && found.every(({ projects }) => projects.every(project => project.always));
    return { computer: CLOUD, name: NAME, online: true, takesWork: !repositories.length || !agents.length ? "no" : always ? "yes" : "asks", repositories, agents, note: NOTE };
  }

  async deliver(handover: AgentHandover, agreed: boolean, { organization = null, own = false, always = false }: CloudTerms = {}): Promise<HandoverSent> {
    const ask = async (yes: boolean, terms = "") => {
      const reply = await this.request("POST", ROOT + terms, { handover, agreed: yes, ...(organization && { organization }) }, { timeoutMs: SEND_MS }).catch(() => null);
      return reply && reply.status < 500 ? reply : null;
    };
    // In the address, where an older server passes over them and asks.
    let reply = await ask(agreed, agreed ? always ? "?always=1" : "" : own ? "?begin=1" : "");
    const mayHaveBegun = agreed || own;
    if (!reply && !mayHaveBegun && !(reply = await ask(false))) return { state: "failed", message: "Cloud didn't answer. Nothing was started there." };
    // It may have arrived. Asking for the same number without a yes can't begin anything, and says once it has begun.
    for (const from = Date.now(); !reply;) {
      if (Date.now() - from >= SETTLED_MS) return { state: "unknown" };
      await new Promise(resolve => setTimeout(resolve, AGAIN_MS));
      const now = await ask(false), known = now && answer.safeParse(now.data).data;
      if (known && ("chatId" in known || (!agreed && known.state === "ask"))) reply = now;
    }
    const { status, data } = reply, result = answer.safeParse(data).data;
    if (status === 200 && result) {
      if (result.state === "refused") return result;
      if (result.state !== "ask") return { ...result, computer: NAME };
      const { to } = handover, project = to.kind === "chat" ? null : (await this.places(organization).catch(() => [])).flatMap(({ projects }) => projects).find(({ projectId }) => projectId === to.projectId);
      return { state: "ask", computer: NAME, repository: project?.name ?? null, ...(!result.organization.personal && { owner: result.organization.name }), ...(own && result.always !== undefined && { always: result.always }) };
    }
    if (status === 200) return mayHaveBegun ? { state: "unknown" } : { state: "failed", message: "Cloud's answer can't be read. Nothing was started there." };
    return { state: "failed", message: this.said(status, data) ?? "Cloud didn't take this work." };
  }

  /** `known`: the state the agent has. The server then answers with another one, or after 25 seconds. `after`: the last message it has read. */
  async read(at: { workspaceId: string; chatId: string }, whole: boolean, by: CloudAsker, { known, after, signal }: { known?: HandoverChat["state"] | undefined; after?: string | undefined; signal?: AbortSignal } = {}): Promise<HandoverChat> {
    const path = `${ROOT}/chats/${at.workspaceId}/${encodeURIComponent(at.chatId)}`;
    const get = async <T>(schema: z.ZodType<T>, rest: string, query: Record<string, string>) => {
      for (const from = Date.now();;) {
        const { status, data } = await this.request("GET", `${path}${rest}?${asked(by, query)}`, undefined, { timeoutMs: HELD_MS, ...(signal && { signal }) }), read = schema.safeParse(data);
        if (status === 200 && read.success) return read.data;
        if (status !== 429) throw new HandoverRefused((status !== 200 && this.said(status, data)) || "Cloud couldn't be asked.", status === 404 && !noWay(status, data));
        // Too many ask at once. That says nothing about the chat: the same question goes out again in a moment.
        if (Date.now() - from >= HELD_MS) return null;
        await new Promise<void>((resolve, reject) => { const timer = setTimeout(resolve, FULL_MS); signal?.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true }); });
        signal?.throwIfAborted();
      }
    };
    const busy = () => new HandoverRefused("Cloud is busy right now. Ask again in a few seconds.");
    const now = await get(chatState, "", { ...(known && { known }) });
    if (now) this.results?.(now.results !== false);
    // Whoever waits goes on waiting. An empty revision: nothing new was heard.
    if (!now) { if (known) return { state: known, revision: "", messages: [] }; throw busy(); }
    if (!whole) return { ...now, messages: [] };
    const page = await get(messages, "/messages", { limit: String(PAGE), ...(after && { after }) });
    if (!page) throw busy();
    const { data, hasMore } = page, rows = data.flatMap(row => workspaceTextMessage(row.id, row.content, Date.parse(row.createdAt), null) ?? []);
    return { ...now, more: hasMore, messages: rows.map(({ messageId, role, text, createdAt }) => ({ id: messageId, role: role === "user" ? "user" as const : "assistant" as const, text, createdAt })) };
  }

  /** The same stop can be asked for again: what it ended the first time has already ended the second. */
  async stop(handoverId: string, by: CloudAsker): Promise<HandoverStopped> {
    for (let left = 3; ; left -= 1) {
      const reply = await this.request("POST", `${ROOT}/${handoverId}/stop?${asked(by)}`, {}).catch(() => null), read = stopped.safeParse(reply?.data).data;
      if (reply?.status === 200 && read) return read;
      if (reply && reply.status !== 429 && reply.status < 500) throw new HandoverRefused(this.said(reply.status, reply.data) ?? "Cloud didn't stop this work.", reply.status === 404 && !noWay(reply.status, reply.data));
      if (left <= 1) throw new HandoverRefused("Cloud didn't answer. The work there may still be running.");
      await new Promise(resolve => setTimeout(resolve, FULL_MS));
    }
  }

  private async places(organization: string | null, timeoutMs?: number) {
    const { status, data } = await this.request("GET", `${ROOT}/places${organization ? `?organization=${organization}` : ""}`, undefined, { ...(timeoutMs !== undefined && { timeoutMs }) }), read = places.safeParse(data);
    // Without the way there, or without the right to it: a plain no.
    if (status === 403 || status === 404) return [];
    if (status !== 200 || !read.success) throw new Error("Unavailable");
    this.results?.(read.data.results !== false);
    return read.data.organizations;
  }
  /** Everything but a missing way it says for itself. */
  private said(status: number, data: unknown): string | null {
    return noWay(status, data) ? "Cloud can't take work from agents yet." : refusal.safeParse(data).data?.error.message ?? null;
  }
}
