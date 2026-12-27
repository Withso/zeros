// ──────────────────────────────────────────────────────────
// spawn-default-chat — auto-create a chat tab for a new workspace
// ──────────────────────────────────────────────────────────
//
// Product invariant: when a workspace is created or comes into view with no
// live chat, it always gets a fresh
// "Untitled" chat tab — there is no "no chat selected" state anymore
// (conversation/chat-view renders a dead pane for a null active chat since
// the EmptyComposer landing was deleted 2026-06-18).
//
// This sits between the workspace-creation handlers in Repository panel and
// the workspace store so every entry point — "+" plus, Create-from
// picker, Quick Start, Open GitHub project, Add local project, plain
// workspace-row click, the tab strip's selection keeper — shares the
// same dispatch flow.
//
// Agent resolution is best-effort, chat creation is not: if no agent
// can be resolved right now (registry probe failed mid engine restart,
// nothing runnable), the chat is created with a null agentId and
// <AutoBindAgent> in conversation/chat-view binds the resolved default on
// mount — the product rule "every chat always has an agent" is enforced
// there. The common path is fully synchronous via the persisted agents
// cache, so there's no multi-second black-pane gap while the registry
// round-trips.
// ──────────────────────────────────────────────────────────

import type { SessionsCtx } from "../features/agent/sessions-context";
import { cloudFolderIsReader } from "./cloud-workspace-creators";
import { workspaceAgentsSnapshot } from "../features/agent/workspace-agent-registry";
import type { BridgeRegistryAgent } from "../platform/bridge/messages";
import { pickAgentForNewChat } from "../features/settings/default-agent";
import { newChatBornDefaults } from "../features/agent/new-chat-defaults";
import { newChatId } from "./chat-id";
import type { ChatThread } from "./store";
import { isRemoteDestinationValue } from "./remote-destination";
import { newRemoteChat } from "./remote-new-chats";
import { isSideChat } from "../features/agent/side-chat-seeds";
import { useWorkspaceDispatch, useWorkspaceStore } from "./workspace-store";

type Dispatch = ReturnType<typeof useWorkspaceDispatch>;

/** Build the ChatThread a fresh "Untitled" chat for `agent` at `folder` is
 *  born as — newChatBornDefaults (default model + effort + posture + fast)
 *  stamped into the standard tab shape. A temporarily unavailable registry
 *  is represented by a null agent; AutoBindAgent fills the binding when the
 *  tab mounts. Shared by every user-facing spawn path so they cannot drift. */
export function bornChatThread(
  agent: BridgeRegistryAgent | null,
  folder: string,
): ChatThread {
  const born = newChatBornDefaults(agent?.id ?? null, folder);
  return {
    id: newChatId(folder),
    folder,
    agentId: agent?.id ?? null,
    agentName: agent?.name ?? null,
    model: born.model,
    effort: born.effort,
    permissionMode: born.permissionMode,
    ...(born.lastModeId ? { lastModeId: born.lastModeId } : {}),
    ...(born.fast ? { fast: true } : {}),
    ...(born.speed ? { speed: born.speed } : {}),
    title: "Untitled",
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
}

function cachedDefaultAgent(folder: string): BridgeRegistryAgent | null {
  // pickAgentForNewChat relaxes from enabled+runnable down to best-detected,
  // so a warm snapshot binds the chat synchronously even on a machine where
  // nothing is signed in yet — the composer's sign-in flow is the recovery
  // surface. Null only for a cold or empty snapshot; AutoBindAgent then
  // resolves the binding (including the empty-registry product fallback)
  // once the live registry answers.
  const cached = workspaceAgentsSnapshot(folder);
  return cached ? pickAgentForNewChat(cached) : null;
}

/** Open an additional chat tab in an already-active workspace. Unlike
 *  spawnDefaultChatForWorkspace, this intentionally does not de-duplicate
 *  against an existing live chat: every invocation is a user request for a
 *  new tab (plus → Chat or ⌘T). */
export async function spawnNewChatTab(args: {
  folder: string;
  sessions: SessionsCtx;
  dispatch: Dispatch;
}): Promise<ChatThread> {
  const { folder, dispatch } = args;
  // Team sharing: a teammate's workspace gets no new chats from this account.
  if (cloudFolderIsReader(folder)) throw new Error("This workspace is read only.");
  const remote = isRemoteDestinationValue(folder);
  // Never put tab creation behind a native registry read. A cold cache creates
  // an agentless tab synchronously; AutoBindAgent fills it on first render.
  const chat = remote ? newRemoteChat(folder) : bornChatThread(cachedDefaultAgent(folder), folder);
  dispatch({ type: "ADD_CHAT", chat, recordWorkspaceActivity: !remote });
  return chat;
}

/** Publish a prepared workspace destination and its first Untitled chat in one
 * store transition. The path is an exact engine reservation, but is not a
 * usable cwd yet; `validationPending` keeps normal selection repair from
 * treating it as a confirmed worktree while the provisional composer renders. */
export function spawnPreparedDefaultChat(args: {
  folder: string;
  repoRoot: string;
  dispatch: Dispatch;
  /** Open with this chat, already at `folder`, instead of a default one. */
  chat?: ChatThread;
}): ChatThread {
  const chat = args.chat ?? bornChatThread(cachedDefaultAgent(args.folder), args.folder);
  args.dispatch({
    type: "ADD_CHAT",
    chat,
    recordWorkspaceActivity: true,
    openWorkspace: {
      repoRoot: args.repoRoot,
      validationPending: true,
    },
  });
  return chat;
}

/** In-flight guard: tracks folders that are currently mid-spawn so two
 *  concurrent callers (e.g. the "+" handler's workspace_create followed
 *  by the user clicking the freshly-created workspace row before React
 *  has flushed the ADD_CHAT dispatch) don't both spawn chats for the
 *  same path. Cleared in the `finally` block once the dispatch lands. */
const inFlightFolders = new Set<string>();

/** A live (non-archived) chat already at this folder, read FRESH from the
 *  store — not from a caller's possibly-stale `chats` snapshot. This is the
 *  dedupe that keeps a slow registry await (5–10 s during an engine respawn)
 *  from stacking a second "Untitled" tab onto a workspace that gained a chat
 *  meanwhile (the "row of duplicate Untitled tabs" bug). */
function liveChatAtFolder(folder: string): ChatThread | undefined {
  // A side chat lives only in its Workbench tab, never in the chat column, so
  // it cannot stand in for the column's chat: with only side chats open the
  // column still needs one of its own.
  return useWorkspaceStore
    .getState()
    .chats.find((c) => !c.archived && c.folder === folder && !isSideChat(c));
}

/** Resolve the default agent + dispatch ADD_CHAT for a freshly created
 *  or selected workspace. Returns true when a chat was spawned, false
 *  when an existing chat was activated instead (never "no chat").
 *  Existing-chat checks read the LIVE store, never a caller snapshot —
 *  so there's no `chats` argument to go stale. */
export async function spawnDefaultChatForWorkspace(args: {
  folder: string;
  sessions: SessionsCtx;
  dispatch: Dispatch;
}): Promise<boolean> {
  const { folder, dispatch } = args;
  // Team sharing: a teammate's workspace gets no new chats from this account.
  if (cloudFolderIsReader(folder)) return false;
  // Coalesce concurrent calls for the same folder. The second caller
  // just activates the in-flight scope so the user still sees the
  // workspace switch immediately; the first caller's dispatch will
  // promote that scope into a real chat tab.
  if (inFlightFolders.has(folder)) {
    dispatch({ type: "SET_NEW_AGENT_FOLDER", folder });
    return false;
  }
  // Belt-and-suspenders: if a chat already exists for this folder, skip
  // the spawn and activate it. Reads the live store (not the caller's
  // `chats` snapshot) so a just-added chat can't be missed.
  const existing = liveChatAtFolder(folder);
  if (existing) {
    dispatch({ type: "SET_ACTIVE_CHAT", id: existing.id });
    return false;
  }
  inFlightFolders.add(folder);
  try {
    // A native registry read is server state and must never sit on the click
    // path. Cold cache is represented by a null binding; AutoBindAgent resolves
    // it after the Untitled tab is already visible.
    const remote = isRemoteDestinationValue(folder);
    const agent = remote ? null : cachedDefaultAgent(folder);
    // Born with the user's unified new-chat defaults (Settings → Models):
    // the global default model (or this family's product fallback), its exact
    // remembered effort/Fast pair, and the plan posture. Shared with the
    // "+" → Chat and ⌘T paths so they
    // can never drift. With no agent resolved, generic defaults apply and
    // AutoBindAgent fills the binding on first render.
    const chat = remote ? newRemoteChat(folder) : bornChatThread(agent, folder);
    dispatch({ type: "ADD_CHAT", chat });
    return true;
  } finally {
    inFlightFolders.delete(folder);
  }
}
