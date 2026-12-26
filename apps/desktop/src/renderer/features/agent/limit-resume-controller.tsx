import { useEffect, useRef } from "react";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { canReadCloudWorkspace, cloudWorkspaceDocument } from "../../state/cloud-workspace-catalog";
import { useCloudReaderLookup } from "../../state/cloud-workspace-creators";
import type { ChatThread } from "../../state/store";
import { useArchivedWorkspaceRows, useLiveWorkspaces, useProjects } from "../../state/use-projects";
import { readOnlyWorkspaceForFolder } from "../../state/workspace-history";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../state/workspace-store";
import { getTeamStoreState } from "../team/team-store";
import { getResumeAtLimitReset, subscribeResumeAtLimitReset } from "../settings/resume-at-limit-reset";
import { LIMIT_RESUME_TICK_MS, LimitResumes, setLimitResumes } from "./limit-resume";
import { envForChat } from "./model-catalog";
import { isRemoteSession } from "./remote-session";
import { retryAgentTurn } from "./retry-agent-turn";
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
      chat: getChat,
      session: (id) => useSessionsStore.getState().sessions[id],
      sessions: () => useSessionsStore.getState().sessions,
      idle: (id) => {
        const activity = current.current.sessions.getCloseActivity(id);
        return !activity.running && activity.queuedCount === 0;
      },
      closed,
      account: () => getTeamStoreState().me?.user.id,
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
        const session = actions.getSession(chat.id);
        if (session?.transcriptState !== "resident") throw new Error("The chat isn't loaded.");
        if (session.sessionId) return true;
        await actions.ensureSession(chat.id, chat.agentId!, { cwd: chat.folder, env: envForChat(chat, session.initialize),
          ...(session.agentRole === "design" ? { agentRole: "design", designDocumentId: session.designDocumentId ?? undefined } : {}) });
        if (!actions.getSession(chat.id)?.sessionId) throw new Error("The agent isn't ready.");
        return true;
      },
      retry: (chatId, stop, resumeAs) => retryAgentTurn({ chatId, prompt: stop.prompt, events: stop.events, newChat: false, resumeAs }, {
        sessions: current.current.sessions, getChat, publishChat: (chat) => current.current.dispatch({ type: "ADD_CHAT", chat }),
      }),
    });
    setLimitResumes(resumes);
    resumes.settingChanged();

    let changed = new Set<string>(), flush: ReturnType<typeof setTimeout> | undefined;
    const note = (chatId: string) => {
      changed.add(chatId);
      flush ??= setTimeout(() => { const ids = changed; flush = undefined; changed = new Set(); resumes.changed(ids); }, 250);
    };
    const stops = [
      subscribeResumeAtLimitReset(() => resumes.settingChanged()),
      useSessionsStore.subscribe((state, previous) => {
        if (state.sessions === previous.sessions) return;
        for (const id in state.sessions)
          if (state.sessions[id] !== previous.sessions[id] && state.sessions[id]!.status !== "streaming") note(id);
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
