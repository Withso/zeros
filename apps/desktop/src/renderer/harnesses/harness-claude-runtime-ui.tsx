// Production transcript and Settings surfaces; all transport/auth data is
// synthetic and offline. No provider process or inference is started here.
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";
import { createRoot } from "react-dom/client";
import { ClaudeRuntimeUiFixture } from "./claude-runtime-ui-fixture";
import { TooltipProvider, Button } from "../shared/ui/primitives";
import { AuthContext, type AuthContextValue } from "../features/auth/auth-context";
import { ActionsCtx, type SessionsActions } from "../features/agent/sessions-context";
import { useWorkspaceStore } from "../state/workspace-store";
import { upsertProject } from "../state/projects-store";
import { notifyProjectsChanged, setWorkspaceRowsForTesting } from "../state/use-projects";
import type { Workspace } from "../platform/git";
import type { ChatThread } from "../state/store";
import { setActiveBridge } from "../platform/bridge/active-bridge";
import type { RuntimeClient } from "../platform/bridge/ws-client";
import { BridgeContext } from "../platform/bridge/use-bridge";
import { acceptOrganizationSnapshot } from "../features/team/team-store";
import { setActiveOrganizationSelection } from "../features/team/active-team";
import { controlPlane } from "../features/team/control-plane";
import { requestProviderSettings, requestUserSettingsSection } from "../features/settings/settings-navigation";
import { envForChatSettings } from "../features/agent/model-catalog";
import { pendingAgentPreferences } from "../platform/agent-preferences";
import { loadAgents } from "../features/agent/agents-cache";
import type { RendererContext } from "../features/agent/renderers/types";

const query = new URLSearchParams(location.search);
const organizationId = "11111111-1111-4111-8111-111111111111";
const otherOrganizationId = "33333333-3333-4333-8333-333333333333";
const cloudFolder = `cloud://${organizationId}/22222222-2222-4222-8222-222222222222`;
const localFolder = "/fixture/workspace";
const folder = query.get("placement") === "cloud" ? cloudFolder : localFolder;
const project = upsertProject({ repoRoot: localFolder, repoSlug: "claude-runtime-ui", name: "Runtime fixture" });
const workspace: Workspace = {
  id: "claude-local-workspace", repoSlug: project.repoSlug, repoRoot: localFolder, path: localFolder,
  organizationId: query.get("owner") === "organization" ? organizationId : null, placement: "local",
  branch: "fixture", baseBranch: "main", status: "in-progress", createdAt: 1, archivedAt: null,
  stashRef: null, prNumber: null, prState: null, prUrl: null, agentId: null, lastActiveAt: null,
};
notifyProjectsChanged();
setWorkspaceRowsForTesting(project.repoSlug, [workspace]);
const agents = [{ id: "claude", name: "Claude Code", description: "", version: "2.1.293", installed: true, authenticated: true }];
const updates: Array<{ chatId: string; env: Record<string, string> }> = [];
const calls: Array<{ op: string }> = [];
Object.assign(window, { __ZEROS_NATIVE__: { invoke: async () => null, on: () => () => {} } });
const bridge = {
  executionIdentity: { kind: "local", sidecar: "active" },
  status: "connected", onStatusChange: () => () => {}, onMessage: () => () => {}, on: () => () => {},
  request: async ({ type, op, args }: { type?: string; op: string; args?: { archived?: boolean } }) => {
    if (type === "AGENT_LIST_AGENTS") return { type: "AGENT_AGENTS_LIST", agents };
    calls.push({ op });
    let result: unknown = {};
    if (op === "project.list") result = { projects: [project] };
    if (op === "workspace.list") result = { workspaces: args?.archived ? [] : [workspace] };
    if (op === "settings.resolve") result = { effective: { browser: { codex_enabled: false, claude_enabled: false } }, sources: {}, layers: [] };
    if (op === "settings.read") result = { doc: {}, exists: true, path: "/fixture/settings.toml" };
    return { result };
  },
} as unknown as RuntimeClient;
setActiveBridge(bridge);
if (query.get("owner") === "organization") {
  const organization = { id: organizationId, name: "Fixture organization", slug: "fixture", logo: null, isPersonal: false,
    role: "owner" as const, defaultTeamId: organizationId, workspaceCapabilities: { local: true, cloud: true },
    teamCapabilities: { multiple: false as const, canCreate: false as const } };
  const otherOrganization = { ...organization, id: otherOrganizationId, name: "Other organization", slug: "other" };
  acceptOrganizationSnapshot({ user: { id: "44444444-4444-4444-8444-444444444444", email: "fixture@example.test", displayName: "Fixture", staffRole: null },
    organizations: [organization, otherOrganization], teams: [organization, otherOrganization] });
  setActiveOrganizationSelection(organizationId, false);
}
controlPlane.me = async () => { throw new Error("Offline fixture membership refresh"); };
const selectPlacement = (placement: "local" | "cloud" | null) => {
  const selectedFolder = placement === "cloud" ? cloudFolder : placement === "local" ? localFolder : null;
  useWorkspaceStore.setState({
    activeChatId: selectedFolder ? "claude-ui-chat" : null, newAgentFolder: null, lastWorkspaceFolder: selectedFolder,
    chats: selectedFolder ? [{ id: "claude-ui-chat", agentId: "claude", folder: selectedFolder } as ChatThread] : [],
  });
};
useWorkspaceStore.setState({ activePage: "dashboard" });
selectPlacement(query.get("placement") === "cloud" ? "cloud" : "local");
await loadAgents(async () => agents);
const sessions = {
  listAgents: async () => agents,
  updateConfig: (chatId: string) => {
    updates.push({ chatId, env: envForChatSettings({ agentId: "claude", initialize: null, model: "claude-haiku-5-5", effort: "medium" }) });
  },
} as unknown as SessionsActions;
const auth: AuthContextValue = { status: "unauthenticated", session: null, userId: null, email: null, oauthError: null,
  startBrowserSignIn: async () => ({ ok: false }), clearOAuthError() {}, cancelPendingOAuth() {}, signOut: async () => {}, signOutEverywhere: async () => {}, accounts: [], refreshAccounts: async () => {}, switchAccount: async () => "unavailable" as const, signOutAccount: async () => {} };
const openSettings = (section: string) => {
  requestUserSettingsSection(section);
  useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
};
const ctx: RendererContext = { isStreaming: false, lastMessageId: null, activeTurnStartedAt: 1, chatId: "claude-ui-chat",
  editBaselines: new Map(), pendingPermission: null, pendingQuestionToolCallIds: new Set(), subagentChildren: new Map(), setMode: null,
  respondToQuestion() {}, respondToPermission() {}, recordPolicy() {}, editAndResubmit() {}, retrySafetyReview: async () => {},
  openBrowserSettings: () => openSettings("browser-use"),
};
Object.assign(window, { claudeRuntimeUi: { updates, calls, preferences: () => [...pendingAgentPreferences().values()],
  openSettings, folder, selectPlacement,
  selectOwner: (owner: "personal" | "organization" | "other") => {
    setActiveOrganizationSelection(owner === "personal" ? null : owner === "organization" ? organizationId : otherOrganizationId, owner === "personal");
    openSettings("browser-use");
  },
} });
if (query.has("settings")) openSettings(query.get("settings")!);
const { SettingsPage } = await import("../features/settings/settings-page");
const { ShellFrame } = await import("../shell/shell-frame");

function Harness() {
  const activePage = useWorkspaceStore(state => state.activePage);
  return (
    <BridgeContext.Provider value={bridge}>
    <AuthContext.Provider value={auth}>
      <ActionsCtx.Provider value={sessions}>
        <TooltipProvider>
          {activePage === "settings" ? <div id="claude-runtime-settings" className="bg-bg1 text-fg1 flex h-screen flex-col"><ShellFrame sidebar={null} sidebarNavActive><SettingsPage /></ShellFrame></div> : (
            <main data-zeros-root="" className="bg-bg1 text-fg1 mx-auto flex min-h-screen max-w-3xl flex-col gap-6 p-6">
              <Button onClick={() => openSettings("models")}>Claude provider settings</Button>
              <ClaudeRuntimeUiFixture ctx={ctx} connected={agents[0].authenticated} openProviderSettings={provider => {
                requestProviderSettings(provider ?? "claude");
                useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
              }} />
            </main>
          )}
        </TooltipProvider>
      </ActionsCtx.Provider>
    </AuthContext.Provider>
    </BridgeContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
