import { useEffect, useRef } from "react";
import { legacyProviderBinding } from "@zeros/protocol/identities";
import { localLimitWait } from "../../state/local-chat-notifications";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { canReadCloudWorkspace, cloudWorkspaceDocument, subscribeCloudWorkspaces } from "../../state/cloud-workspace-catalog";
import { useCloudReaderLookup } from "../../state/cloud-workspace-creators";
import type { ChatThread } from "../../state/store";
import { useArchivedWorkspaceRows, useLiveWorkspaces, useProjects } from "../../state/use-projects";
import { readOnlyWorkspaceForFolder } from "../../state/workspace-history";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../state/workspace-store";
import { askAutoFix } from "../../shell/pr/auto-fix";
import { getTeamStoreState } from "../team/team-store";
import { getResumeAtLimitReset, subscribeResumeAtLimitReset } from "../settings/resume-at-limit-reset";
import { LIMIT_RESUME_TICK_MS, LimitResumes, setLimitResumes } from "./limit-resume";
import { envForChat } from "./model-catalog";
import { isRemoteSession } from "./remote-session";
import { retryAgentTurn } from "./retry-agent-turn";
import { waitingForLocalRetry } from "./session-close-lifecycle";
import { useAgentSessions } from "./sessions-hooks";
import { useSessionsStore } from "./sessions-store";

const LOCK = "zeros-limit-resume";

/** Runs the waits for usage limits for the whole app session, whatever is on screen. */
export function LimitResumeController() {
  const sessions = useAgentSessions(), dispatch = useWorkspaceDispatch();
  const { workspaces: live } = useLiveWorkspaces(), { workspaces: archived } = useArchivedWorkspaceRows();
  const { projects } = useProjects(), isReader = useCloudReaderLookup();
  const current = useRef({ sessions, dispatch, live, archived, projects, isReader });
  current.current = { sessions, dispatch, live, archived, projects, isReader };

  useEffect(() => {
    const getChat = (id: string) => useWorkspaceStore.getState().chats.find((chat) => chat.id === id);
    const closed = (chat: ChatThread): boolean => {
      if (chat.archived || chat.kind === "terminal" || isRemoteSession(chat.id, chat.folder)) return true;
      const now = current.current, rows = new Map([...now.archived, ...now.live].map((row) => [row.id, row]));
      return now.isReader(chat.folder) || readOnlyWorkspaceForFolder(chat.folder, [...rows.values()], now.projects) !== null;
    };
    const resumes = new LimitResumes({
      now: Date.now,
      settingOn: getResumeAtLimitReset,
      localWait: localLimitWait,
      chat: getChat,
      session: (id) => useSessionsStore.getState().sessions[id],
      sessions: () => useSessionsStore.getState().sessions,
      idle: (id) => {
        const activity = current.current.sessions.getCloseActivity(id);
        return !activity.running && (activity.queuedCount === 0 ||
          waitingForLocalRetry(id, useSessionsStore.getState().sessions[id]));
      },
      closed,
      account: () => getTeamStoreState().me?.user.id,
      lastStop: (chat) => {
        const target = parseCloudWorkspaceKey(chat.folder);
        return target ? cloudWorkspaceDocument(target)?.personStoppedAt : undefined;
      },
      reachable: (chat) => {
        if (navigator.onLine === false) return false;
        const target = parseCloudWorkspaceKey(chat.folder);
        return target ? canReadCloudWorkspace(cloudWorkspaceDocument(target)) : getActiveBridge()?.status === "connected";
      },
      prepare: async (chat, turnId) => {
        const actions = current.current.sessions;
        await actions.hydrateChat(chat.id);
        // Reads the message's receipt again: another device may have sent it, or the server may still run it.
        if (isCloudWorkspace(chat.folder)) return !await actions.recoverCloudPrompt(chat.id, turnId);
        const session = actions.getSession(chat.id), agentId = chat.agentId!;
        if (session?.transcriptState !== "resident") throw new Error("The chat isn't loaded.");
        if (!session.sessionId || session.status !== "ready") {
          const options = { agentName: chat.agentName ?? agentId, cwd: chat.folder, env: envForChat(chat, session.initialize),
            ...(session.agentRole === "design" ? { agentRole: "design" as const, designDocumentId: session.designDocumentId ?? undefined } : {}) };
          // After a restart only the chat still names the agent's own conversation.
          const conversation = session.providerBinding ?? (chat.providerBinding?.providerId === agentId ? chat.providerBinding
            : chat.sessionId ? legacyProviderBinding(agentId, chat.sessionId) : null);
          if (!await actions.loadIntoChat(chat.id, agentId, conversation, options)) await actions.ensureSession(chat.id, agentId, options);
          const ready = actions.getSession(chat.id);
          if (!ready?.sessionId || ready.status !== "ready") throw new Error("The agent isn't ready.");
          // Starting the agent lets go of the messages of a chat nobody looks at.
          await actions.hydrateChat(chat.id);
        }
        return true;
      },
      retry: (chatId, stop, resumeAs) => retryAgentTurn({ chatId, prompt: stop.prompt, events: stop.events, newChat: false, resumeAs }, {
        sessions: current.current.sessions, getChat, askAutoFix, publishChat: (chat) => current.current.dispatch({ type: "ADD_CHAT", chat }),
      }),
    });
    setLimitResumes(resumes);
    resumes.settingChanged();

    let changed = new Set<string>(), ended = new Set<string>(), flush: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const ids = changed, turns = ended;
      flush = undefined; changed = new Set(); ended = new Set();
      resumes.changed(ids);
      if (!getResumeAtLimitReset()) return;
      // A chat nobody looks at lets go of its messages when its turn ends. Read them to see whether a limit stopped it.
      for (const id of turns) {
        const session = useSessionsStore.getState().sessions[id];
        if (session?.transcriptState === "cold" && (session.turnFailed || session.status === "failed" ||
            session.cloudOutbox?.states[session.foregroundTurnId ?? ""] === "failed")) void current.current.sessions.hydrateChat(id).catch(() => {});
      }
    };
    const note = (chatId: string) => { changed.add(chatId); flush ??= setTimeout(check, 250); };
    const stops = [
      subscribeResumeAtLimitReset(() => resumes.settingChanged()),
      subscribeCloudWorkspaces(() => resumes.workspacesChanged()),
      useSessionsStore.subscribe((state, previous) => {
        if (state.sessions === previous.sessions) return;
        for (const id in state.sessions) {
          const session = state.sessions[id]!, before = previous.sessions[id];
          if (session === before || session.status === "streaming") continue;
          if (before?.status === "streaming") ended.add(id);
          // A Stop ends the wait now: an agent that is starting replaces this state in a moment.
          if (session.lastStopReason === "cancelled" && before?.lastStopReason !== "cancelled") resumes.changed([id]);
          note(id);
        }
      }),
      useWorkspaceStore.subscribe((state, previous) => {
        if (state.chats === previous.chats) return;
        const before = new Map(previous.chats.map((chat) => [chat.id, chat]));
        for (const chat of state.chats) if (before.get(chat.id) !== chat) note(chat.id);
      }),
    ];

    // One window sends: two would each send the message.
    const life = new AbortController();
    const run = () => new Promise<void>((resolve) => {
      if (life.signal.aborted) { resolve(); return; }
      const timer = setInterval(() => void resumes.tick(), LIMIT_RESUME_TICK_MS);
      void resumes.tick();
      life.signal.addEventListener("abort", () => { clearInterval(timer); resolve(); }, { once: true });
    });
    if (navigator.locks) void navigator.locks.request(LOCK, { signal: life.signal }, run).catch(() => {});
    else void run();
    return () => {
      life.abort();
      clearTimeout(flush);
      for (const stop of stops) stop();
      setLimitResumes(null);
    };
  }, []);
  return null;
}
