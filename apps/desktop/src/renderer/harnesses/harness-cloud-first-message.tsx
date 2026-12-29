// The first message of a new cloud workspace, from Create until its machine is ready. Real Create, chat view, sessions
// provider, message journal and outbox; the control plane is the test's, and the machine only gives its status.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { useEffect, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import type { CloudWorkspaceDocument } from "../platform/cloud-workspace-contract";
import type { BridgeMessage } from "../platform/bridge/messages";

const target = { organizationId: "11111111-1111-4111-8111-111111111111", workspaceId: "22222222-2222-4222-8222-222222222222" };
const user = { sub: "33333333-3333-4333-8333-333333333333", email: "fixture@example.test", name: "Fixture", provider: "workos" as const, sessionId: "fixture-sign-in" };
window.__ZEROS_NATIVE__ = { on: () => () => {}, invoke: async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
  if (command === "auth_get_session_user") return user as T;
  if (command === "auth_get_access_token") return { access_token: "fixture-session" } as T;
  if (command === "cloud_chat_cache") {
    const reply = (result: unknown) => ({ ok: true, result }) as T;
    if (args?.op === "bind") return reply({ lease: "44444444-4444-4444-8444-444444444444" });
    if (args?.op === "list") return reply({ items: [], nextAfter: null });
    return reply(args?.op === "read" ? { range: null, pending: null } : null);
  }
  return null as T;
} };

const { cloudWorkspaceKey } = await import("../platform/bridge/cloud-workspace-key");
const { RuntimeClient } = await import("../platform/bridge/ws-client");
const { WorkspaceRuntimeClient } = await import("../platform/bridge/workspace-runtime-client");
RuntimeClient.prototype.connect = () => new Promise(() => {});
// The machine answers nothing until it is ready; from then on it takes a file. The list of workspaces is the catalog's.
let ready!: () => void;
const machineReady = new Promise<void>(resolve => { ready = resolve; });
const request = WorkspaceRuntimeClient.prototype.request;
WorkspaceRuntimeClient.prototype.openWorkspace = () => machineReady;
WorkspaceRuntimeClient.prototype.workspaceExecutionKey = () => "fixture";
WorkspaceRuntimeClient.prototype.request = async function <T extends BridgeMessage = BridgeMessage>(this: InstanceType<typeof WorkspaceRuntimeClient>,
  message: Partial<BridgeMessage> & { type: string }, options?: never): Promise<T> {
  const { op, params } = message as { op?: string; params?: { attachmentId: string; filename: string; mimeType: string; totalBytes: number; base64: string } };
  if (op === "workspace.list") return request.call(this, message, options) as Promise<T>;
  if (op !== "attachment.write" || !params) return new Promise(() => {});
  const relativePath = `.context/attachments/assets/${params.attachmentId}/${params.filename}`;
  return { type: "WORKSPACE_RESPONSE", op, result: { relativePath, absolutePath: `/home/user/project/${relativePath}`, mimeType: params.mimeType,
    bytes: params.totalBytes, ...(params.base64 ? {} : { pending: true }) } } as unknown as T;
};

const { installAccountPresentationIdentity } = await import("../state/account-presentation");
const { acceptOrganizationSnapshot } = await import("../features/team/team-store");
const { setActiveOrganizationSelection } = await import("../features/team/active-team");
const { acceptCloudWorkspaceDocument, cloudProjectForFolder } = await import("../state/cloud-workspace-catalog");
const { notifyWorkspacesChanged } = await import("../state/use-projects");
const { useWorkspaceStore } = await import("../state/workspace-store");
const { useSessionsStore } = await import("../features/agent/sessions-store");
const { createDispatcherChat } = await import("../shell/dispatcher/dispatcher-chat");
const { filesToAttachments } = await import("../features/agent/composer-editor/attachment-io");
const { prepareAttachmentSource } = await import("../features/agent/attachment-sources");
const [{ BridgeProvider }, { AgentSessionsProvider }, { ChatView }, { TooltipProvider }] = await Promise.all([
  import("../platform/bridge/use-bridge"), import("../features/agent/sessions-provider"),
  import("../shell/conversation/chat-view"), import("../shared/ui/primitives"),
]);

installAccountPresentationIdentity(user);
const organization = { id: target.organizationId, slug: "fixture", name: "Example organization", logo: null,
  isPersonal: false, role: "admin" as const, defaultTeamId: target.organizationId,
  workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false as const, canCreate: false as const } };
acceptOrganizationSnapshot({ user: { id: user.sub, email: user.email, displayName: "Fixture", staffRole: null }, organizations: [organization], teams: [organization] });
setActiveOrganizationSelection(target.organizationId, false);

const folder = cloudWorkspaceKey(target), text = "Start with the failing test";
// The list of workspaces outlives a reload, so a later page's rows are newer.
let chatId: string | undefined, version = Date.now();
const listeners = new Set<() => void>();
function publish(status: CloudWorkspaceDocument["status"], more: Partial<CloudWorkspaceDocument> = {}) {
  const at = new Date(++version).toISOString();
  acceptCloudWorkspaceDocument({
    id: target.workspaceId, organizationId: target.organizationId, teamId: target.organizationId, createdBy: user.sub,
    name: "w-1", placement: "cloud", status, version, error: null, deletedAt: null, createdAt: "2026-10-01T10:00:00Z", updatedAt: at,
    capabilities: { canWrite: true, canStart: true, canManage: true, startUnavailableReason: null, promptOutbox: 1 },
    repository: { forge: "github.com", owner: "example", name: "project", revision: "refs/heads/main" },
    generation: { number: 1, architecture: "x86_64", resources: { cpuMillicores: 2000, memoryMiB: 4096, storageMiB: 20480 }, observedState: "running", lastObservedAt: null }, ...more,
  });
  if (status === "ready") ready();
}

/** What a person can see of the message, whenever a painted frame shows something else than the one before. */
const frames: { at: number; row: string | null; bubble: number; files: number; place: boolean; box: string }[] = [];
const visible = (selector: string) => [...document.querySelectorAll(selector)].filter(node => node.getClientRects().length > 0);
function look() {
  const card = visible("[data-queued-messages]")[0];
  const found: Element[] = [], walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const parent = walk.currentNode.parentElement;
    if (parent?.getClientRects().length && walk.currentNode.nodeValue?.includes(text)) found.push(parent);
  }
  const files = card ? card.querySelectorAll("svg.lucide-paperclip").length
    : visible("*").filter(node => node.childElementCount === 0 && node.textContent === "setup-notes.md").length;
  const frame = { at: Math.round(performance.now()),
    row: card ? card.querySelector("button")!.textContent + (found.some(node => card.contains(node)) ? "" : " (without the message)") : null,
    bubble: found.filter(node => !card?.contains(node)).length, files,
    place: visible("*").some(node => node.childElementCount === 0 && node.textContent === "Created"),
    box: visible('[contenteditable="true"]')[0]?.textContent ?? "" };
  const last = frames.at(-1);
  if (chatId && (!last || JSON.stringify({ ...last, at: 0 }) !== JSON.stringify({ ...frame, at: 0 }))) frames.push(frame);
  requestAnimationFrame(look);
}
requestAnimationFrame(look);

Object.assign(window, { cloudFirstMessageFixture: {
  frames, publish,
  get session() { return chatId ? useSessionsStore.getState().sessions[chatId] : undefined; },
  get title() { return useWorkspaceStore.getState().chats.find(chat => chat.id === chatId)?.title; },
  /** What Create does once the server has answered: the chat opens in the workspace whose machine still starts. */
  async create({ file, message = true }: { file?: boolean; message?: boolean } = {}) {
    const attachments = !file ? [] : await filesToAttachments([new File(["# Setup notes\n"], "setup-notes.md", { type: "text/markdown" })],
      { agentName: "Codex", modelId: "gpt-6.1-sol", agentSupportsImage: false, portableSources: true });
    for (const attachment of attachments) await prepareAttachmentSource(attachment);
    publish("provisioning");
    chatId = createDispatcherChat({ dispatch: useWorkspaceStore.getState().dispatch, repoRoot: folder, folder, validationPending: true, payload: {
      selection: { agentId: "codex", agentName: "Codex", model: "gpt-6.1-sol" }, effort: "high", fast: false,
      permissionMode: "auto", lastModeId: null, additionalDirectories: [],
      serialized: message ? { isEmpty: false, displayText: text, segments: [], attachments,
        json: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] },
          ...attachments.map(({ id, name, mimeType, kind }) => ({ type: "paragraph", content: [{ type: "attachment", attrs: { attachmentId: id, name, mimeType, kind } }] }))] } } : null,
    } });
    for (const listener of listeners) listener();
  },
} });

function Harness() {
  const id = useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => chatId);
  // In the app the sidebar has read the list of workspaces; here only the chat asks for it.
  useEffect(() => { if (id) notifyWorkspacesChanged(cloudProjectForFolder(folder)?.repoSlug); }, [id]);
  return <div className="h-screen bg-bg1 text-fg2">{id && <ChatView chatId={id} />}</div>;
}
createRoot(document.getElementById("root")!).render(<TooltipProvider><BridgeProvider><AgentSessionsProvider><Harness /></AgentSessionsProvider></BridgeProvider></TooltipProvider>);
