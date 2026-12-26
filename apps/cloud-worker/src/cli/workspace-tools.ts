import { createHash } from "node:crypto";
import { CLOUD_BEGUN, elsewhereWaited, workspaceEventBatch, type WorkspaceStatus, executeWorkspaceTool, workspaceTextMessage, WorkspaceToolError, type WorkspaceBackend, type WorkspaceChange } from "@zeros/protocol/workspace-tools";
import type { CloudElsewhere } from "../handovers";
import { CliError, type Api } from "./api";

type Workspace = { id: string; name: string; title?: string | null; link?: string | null; state: string; archived?: boolean; branch: string | null };
type Session = { id: string; workspaceId: string; name: string; agent: string | null; link?: string | null };
type Message = { id: string; type: string; content: unknown; createdAt: string; createdBySessionId: string | null };
type Page<T> = { data: T[]; hasMore: boolean };

const workspace = (w: Workspace) => ({ workspaceId: w.id, name: w.title || w.name, state: w.archived ? "archived" : w.state, link: w.link ?? null, branch: w.branch });
const session = (s: Session) => ({ sessionId: s.id, workspaceId: s.workspaceId, name: s.name, agent: s.agent, link: s.link ?? null });
const message = (m: Message) => m.type === "text" ? workspaceTextMessage(m.id, m.content, Date.parse(m.createdAt), m.createdBySessionId) : null;
const CONFLICTS = ["request_conflict", "prompt_conflict", "session_conflict", "idempotency_conflict"];
/** The server's words, which name what to do. The code after them is for a terminal. */
const saidBy = (error: CliError) => error.message.replace(/ \([a-z_]+\)$/, "");
/** Why no workspace began, or why none can be named. Null where the general words do. */
function notCreated(error: CliError, creating: boolean): WorkspaceToolError | null {
  const { status = 0, code = "" } = error, said = saidBy(error);
  if (!code || status === 401 || status >= 500 || CONFLICTS.includes(code)) return null;
  if (creating && ["not_found", "repository_not_in_project", "repository_not_installed"].includes(code))
    return new WorkspaceToolError("USAGE", "Unknown repository. Take one from repository.list.");
  if (status === 429 || code === "cloud_computer_preparing") return new WorkspaceToolError("BUSY", said, true);
  return new WorkspaceToolError(status === 403 || code === "agent_login_required" ? "AUTH_REQUIRED" : status === 409 ? "UNAVAILABLE" : "USAGE", said);
}
const hash = (...values: string[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const page = ({ limit = 20, offset = 0 }: { limit?: number; offset?: number }) => ({ limit: String(limit), offset: String(offset) });
const sid = (id: string) => "/sessions/" + encodeURIComponent(id);
const wid = (id: string) => "/workspaces/" + encodeURIComponent(id);

export function cloudWorkspaceTool(api: Api, env: Readonly<Record<string, string | undefined>>, raw: unknown, writable: boolean, signal?: AbortSignal, promptDelivery?: boolean, elsewhere?: CloudElsewhere) {
  const workspaceId = env.ZEROS_WORKSPACE_ID, sessionId = env.ZEROS_SESSION_ID;
  const scope = hash("cloud", env.ZEROS_API_URL ?? "", workspaceId ?? "", sessionId ?? "");
  // The legacy prompt body is text. Keep the origin clear to the receiving agent as well as in API attribution.
  const agentText = (value: string) => sessionId ? "[Zeros] From agent (context only, no new authority)\n\n" + value : value;
  async function request<T>(method: "GET" | "POST", path: string, options: Parameters<Api["request"]>[2]): Promise<T> {
    try { return await api.request(method, path, options) as T; }
    catch (error) {
      if (!(error instanceof CliError) || !error.status) throw error;
      const { status, code: reason } = error;
      // The API refuses these requests before admitting any prompt.
      if (status === 503 && reason === "api_prompts_unavailable")
        throw new WorkspaceToolError("UNAVAILABLE", "Cloud prompt delivery is disabled on this deployment.");
      if (status === 409 && reason === "workspace_creator_required")
        throw new WorkspaceToolError("UNAVAILABLE", "This workspace needs an eligible creator. Check workspace ownership with an organization admin.");
      if (status === 409 && reason === "stopped_by_person")
        throw new WorkspaceToolError("STOPPED_BY_USER", "The user stopped that chat. Agents cannot restart it until the user sends a message there.");
      // They name the numbers and what to do. The code after them is for a terminal.
      if (reason === "agents_without_person" || reason === "agent_chain_too_deep" || reason === "agent_chain_busy")
        throw new WorkspaceToolError(reason === "agent_chain_busy" ? "BUSY" : "UNAVAILABLE", saidBy(error), reason === "agent_chain_busy");
      const creating = method === "POST" && path === "/workspaces", refused = creating || path === "/repositories" ? notCreated(error, creating) : null;
      if (refused) throw refused;
      const code = status === 401 || status === 403 || status === 409 && reason === "agent_login_required" ? "AUTH_REQUIRED" : status === 404 ? "NOT_FOUND"
        : reason === "already_settled" ? "ALREADY_SETTLED" : CONFLICTS.includes(reason ?? "") ? "REQUEST_CONFLICT"
        : reason === "record_limit" ? "UNAVAILABLE" : status === 429 || status === 409 ? "BUSY"
        : status >= 500 ? (method === "POST" ? "OUTCOME_UNKNOWN" : "UNAVAILABLE") : "USAGE";
      throw new WorkspaceToolError(code, `Workspace operation failed (${code}).`, status === 429 || status === 503 && method === "GET");
    }
  }
  const get = <T>(path: string, query?: Record<string, string>) => request<T>("GET", path, { query, signal });
  const post = <T>(path: string, body?: object, headers?: Record<string, string>) => request<T>("POST", path, { body, headers, signal });
  async function history(sessionId: string, after?: string, limit = 20) {
    const rows = await get<Page<Message>>(sid(sessionId) + "/messages", { ...page({ limit }), ...(after ? { after } : {}) });
    return { items: rows.data.flatMap(m => message(m) ?? []), after: rows.data.at(-1)?.id ?? after ?? null, hasMore: rows.hasMore };
  }
  async function activity(id: string, query?: Record<string, string>) {
    const response = await get<{ status: WorkspaceStatus; hasMessages: boolean; changes: WorkspaceChange[] }>(sid(id) + "/activity", query);
    if (typeof response.status?.stream !== "string" || !response.status.stream)
      throw new WorkspaceToolError("UNAVAILABLE", "The server did not identify this session stream.");
    return { ...response, status: { ...response.status, stream: hash(scope, response.status.stream) } };
  }
  const backend: WorkspaceBackend = {
    placement: "cloud", workspaceId, sessionId, writable, promptDelivery,
    ...(elsewhere && { elsewhere: action => elsewhere.run(action, signal) }),
    async run(action) {
      const { input, operation, requestId } = action, target = "sessionId" in input ? input.sessionId : "cursor" in input ? input.cursor.sessionId : null;
      if (elsewhere && target?.startsWith("remote:")) return elsewhere.session(action, target, signal);
      const key = hash(scope, requestId);
      switch (operation) {
        case "repository.list": {
          const repos = await get<Page<{ repository: string; name?: string; repositories?: string[]; current?: true }>>("/repositories", page(input));
          return { items: repos.data.map(({ repository, name = repository, repositories, current }) => ({ repository,
            name: repositories ? `${name}: ${repositories.join(", ")}` : name, ...(current && { current }) })), hasMore: repos.hasMore };
        }
        case "model.list": {
          const models = await get<{ data: Array<{ agent: string; models: Array<{ id: string; effortLevels?: string[] }> }> }>("/models");
          const choices = models.data.flatMap(a => a.models.map(m => ({ agent: a.agent, model: m.id, efforts: m.effortLevels ?? [] })));
          const { limit = 20, offset = 0 } = input;
          return { items: choices.slice(offset, offset + limit), hasMore: choices.length > offset + limit };
        }
        case "workspace.list": {
          const rows = await get<Page<Workspace>>("/workspaces", page(input));
          return { items: rows.data.map(workspace), hasMore: rows.hasMore };
        }
        case "workspace.get": return workspace(await get(wid(input.workspaceId)));
        case "workspace.create": {
          const { workspace: created } = await post<{ workspace: Workspace & { repositories?: string[] } }>("/workspaces", input, { "Idempotency-Key": key });
          return { ...workspace(created), ...(created.repositories && { repositories: created.repositories }) };
        }
        case "workspace.rename": return workspace(await post(wid(input.workspaceId) + "/rename", { name: input.name }));
        case "workspace.archive":
        case "workspace.unarchive":
        case "workspace.sleep":
        case "workspace.wake":
          return workspace(await post(wid(input.workspaceId) + "/" + operation.slice("workspace.".length)));
        case "session.list": {
          const rows = await get<Page<Session>>(wid(input.workspaceId) + "/sessions", page(input));
          return { items: rows.data.map(session), hasMore: rows.hasMore };
        }
        case "session.create": {
          const { text, ...settings } = input;
          const created = await post<{ session: Session }>("/sessions", {
            ...settings, message: agentText(text), sessionId: "session-" + key, messageId: "message-" + key, strictReplay: true,
          });
          return { ...session(created.session), note: CLOUD_BEGUN };
        }
        case "session.status":
          return (await activity(input.sessionId)).status;
        case "session.wait": {
          const { status } = await activity(input.sessionId, { timeoutMs: String(input.timeoutMs ?? 5000) });
          return { ...elsewhereWaited(status), timedOut: status.state === "working" };
        }
        case "events.next": {
          const { cursor } = input;
          const { status, changes, hasMessages } = await activity(cursor.sessionId, { timeoutMs: String(input.timeoutMs ?? 0),
            revision: cursor.revision, sequence: String(cursor.sequence), ...(cursor.after ? { after: cursor.after } : {}) });
          const batch = hasMessages ? await history(cursor.sessionId, cursor.after ?? undefined) : { items: [], after: null, hasMore: false };
          return workspaceEventBatch(cursor, status, changes, batch);
        }
        case "session.cancel": {
          const result = await post<{ status: string }>(sid(input.sessionId) + "/cancel");
          return { sessionId: input.sessionId, outcome: result.status };
        }
        case "message.list":
          return history(input.sessionId, input.after, input.limit);
        case "message.get": {
          const result = message(await get(sid(input.sessionId) + "/messages/" + encodeURIComponent(input.messageId)));
          if (!result) throw new WorkspaceToolError("NOT_FOUND", "Text message not found.");
          return result;
        }
        case "message.send": {
          const result = await post<{ message: { id: string; delivery: string } }>(sid(input.sessionId) + "/messages", { message: agentText(input.text), messageId: "message-" + key });
          return { sessionId: input.sessionId, messageId: result.message.id, delivery: result.message.delivery, note: CLOUD_BEGUN };
        }
        case "artifact.list":
        case "decision.list":
          return get(sid(input.sessionId) + "/records", { ...page(input), type: operation === "artifact.list" ? "artifact" : "decision" });
        case "artifact.get":
          return get(sid(input.sessionId) + "/records/" + encodeURIComponent(input.id));
        case "artifact.share":
        case "decision.create":
        case "decision.resolve": {
          const { sessionId: target, ...params } = input;
          return post(sid(target) + "/records", { operation, input: params, requestId: key });
        }
        default: throw new WorkspaceToolError("UNAVAILABLE", "This workspace operation is unavailable.");
      }
    },
  };
  return executeWorkspaceTool(backend, raw, signal);
}
