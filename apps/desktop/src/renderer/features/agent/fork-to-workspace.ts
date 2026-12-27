// "Fork to new workspace": a second workspace with the same files, and a chat
// there that has this one's history attached. The engine copies the files; the
// ordinary create flow shows, names and, on failure, removes the workspace.

import { create } from "zustand";

import type { WorkspaceForkCheckWire } from "../../platform/bridge/workspace-bridge";
import { workspaceForkCheck, type Workspace } from "../../platform/git";
import { toast } from "../../shared/ui/primitives/elements";
import { FORK_FAILED, createWorkspaceForProject, toastCreateFailure } from "../../shell/create-workspace";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { normalizeProjectRoot, type Project } from "../../state/projects-store";
import { isRemoteWorkspaceRow } from "../../state/remote-destination";
import type { ChatThread } from "../../state/store";
import { useLiveWorkspaces, useProjects } from "../../state/use-projects";
import { findWorkspaceForFolder, folderIsWithinRoot } from "../../state/workspace-resolution";
import { useWorkspaceStore } from "../../state/workspace-store";
import { canCreateWorkspaceIn } from "../team/organization-capabilities";
import { getActiveOrganizationSnapshot } from "../team/team-store";
import type { TranscriptSnapshot } from "./chat-transcript-attach";
import { deliverTextAttachmentToChat } from "./composer-text-attachment-delivery";
import { buildForkTranscriptAttachment, createForkedChat } from "./fork-chat";
import { canForkChat, readLatestTurnTranscript, turnInFlight } from "./fork-chat-tab";
import { useSessionsStore } from "./sessions-store";
import type { AgentMessage } from "./use-agent-session";

export interface ForkQuestion {
  repositories: string[];
  agentsWorking: boolean;
  answer: (go: boolean) => void;
}

/** What a person must know before a fork goes on; shown by ForkToWorkspaceDialogHost. */
export const useForkQuestion = create<{ question: ForkQuestion | null }>(() => ({ question: null }));

function ask(found: Omit<ForkQuestion, "answer">): Promise<boolean> {
  useForkQuestion.getState().question?.answer(false);
  return new Promise((resolve) => {
    useForkQuestion.setState({
      question: {
        ...found,
        answer: (go) => {
          useForkQuestion.setState({ question: null });
          resolve(go);
        },
      },
    });
  });
}

/** `text` with every path into `from` pointing into `to`. A sibling such as `<from>2` keeps its path. */
export function movePaths(text: string, from: string, to: string): string {
  return text.split(from).reduce((moved, rest) => moved + (/^[\p{L}\p{N}_-]|^\.[\p{L}\p{N}_]/u.test(rest) ? from : to) + rest);
}

type Reads = {
  chat: ChatThread;
  last: AgentMessage | undefined;
  sourceLabel: string;
  done: Promise<[WorkspaceForkCheckWire, TranscriptSnapshot]>;
};

const WARM_MS = 5_000;
let warmed: Reads | null = null;

const lastMessage = (chatId: string) => useSessionsStore.getState().sessions[chatId]?.messages.at(-1);

/** The reads made ahead, unless the chat has moved on: its history would miss a turn whose edits are copied. */
const warmFor = (chat: ChatThread): Reads | null =>
  warmed?.chat === chat && warmed.last === lastMessage(chat.id) && !turnInFlight(chat.id) ? warmed : null;

/** What a fork must know first, and the history: without it there is nothing to open the workspace for. */
function read(chat: ChatThread, workspace: Workspace): Reads {
  const held = warmFor(chat);
  if (held) return held;
  const { sourceLabel, snapshot } = readLatestTurnTranscript(chat);
  return { chat, last: lastMessage(chat.id), sourceLabel, done: Promise.all([workspaceForkCheck(workspace.id), snapshot]) };
}

/** Reads ahead of the click, on hover or focus. A failure stays silent until then, and the engine checks again. */
function warm(chat: ChatThread, workspace: Workspace): void {
  if (warmFor(chat)) return;
  const reads = read(chat, workspace);
  reads.done.catch(() => {});
  warmed = reads;
  setTimeout(() => {
    if (warmed === reads) warmed = null;
  }, WARM_MS);
}

const signId = (chatId: string) => `fork-${chatId}`;

/** Says that a fork is on its way. A warm one opens sooner than this and needs no word. */
function showStarting(chatId: string): () => void {
  const id = signId(chatId);
  const timer = setTimeout(() => toast.info("Forking to new workspace…", { id, duration: Infinity }), 100);
  return () => {
    clearTimeout(timer);
    if (toast.isShown(id)) toast.dismiss(id);
  };
}

const starting = new Set<string>();

export async function forkToNewWorkspace(chat: ChatThread, workspace: Workspace, project: Project): Promise<void> {
  // One at a time until the new workspace is on screen; then this chat can be forked again.
  if (starting.has(chat.id)) {
    toast.info("Still forking this chat…", { id: signId(chat.id), duration: Infinity });
    return;
  }
  starting.add(chat.id);
  let hide = showStarting(chat.id);
  let waiting = true;
  const opened = () => {
    if (!waiting) return;
    waiting = false;
    hide();
    starting.delete(chat.id);
  };
  try {
    const { sourceLabel, done } = read(chat, workspace);
    warmed = null;
    // An agent may have started since the hover, and the engine doesn't refuse that.
    const [[{ repositories }, transcript], { agentsWorking }] = await Promise.all([
      done, workspaceForkCheck(workspace.id, { agentsOnly: true }),
    ]);
    if (agentsWorking || repositories.length > 0) {
      hide();
      if (!(await ask({ repositories, agentsWorking }))) return;
      hide = showStarting(chat.id);
    }
    const { dispatch } = useWorkspaceStore.getState();
    await createWorkspaceForProject({
      project,
      dispatch,
      fork: {
        workspaceId: workspace.id,
        leaveBehind: repositories,
        // Back to where the person started, unless they moved on meanwhile.
        onRollback: ({ id }) => {
          if (useWorkspaceStore.getState().activeChatId === id) dispatch({ type: "SET_ACTIVE_CHAT", id: chat.id });
        },
        chat: (folder) => {
          opened();
          const fresh = createForkedChat({
            ...chat,
            folder,
            additionalDirectories: chat.additionalDirectories?.filter((directory) => !folderIsWithinRoot(directory, workspace.path)),
          });
          deliverTextAttachmentToChat(
            fresh.id,
            buildForkTranscriptAttachment({
              sourceChatId: chat.id,
              sourceLabel,
              // The agent works in the copy, so the history must not send it back.
              text: movePaths(transcript.text, workspace.path, folder),
              complete: transcript.complete,
            }),
          );
          return fresh;
        },
      },
    });
  } catch (error) {
    toastCreateFailure(FORK_FAILED, error);
  } finally {
    opened();
  }
}

/** The menu item for this chat, or null where a fork makes no sense: only a
 * Local worktree in Code has files to copy, and only where plain create would
 * make a Local workspace. */
export function useForkToWorkspace(
  chat: ChatThread | undefined,
): { fork: () => void; warm: () => void; disabled: boolean; disabledReason: string | null } | null {
  const { workspaces } = useLiveWorkspaces();
  const { projects } = useProjects();
  if (!chat || chat.archived || chat.kind === "terminal") return null;
  const workspace = findWorkspaceForFolder(chat.folder, workspaces);
  if (!workspace || isLocalMainWorkspace(workspace) || workspace.placement === "cloud" || isRemoteWorkspaceRow(workspace) ||
      workspace.kind === "design" || workspace.present === false) return null;
  const root = normalizeProjectRoot(workspace.repoRoot);
  const project = projects.find((candidate) => normalizeProjectRoot(candidate.repoRoot) === root);
  if (!project || !canCreateWorkspaceIn(getActiveOrganizationSnapshot(), "local")) return null;
  const working = turnInFlight(chat.id);
  const unavailable = !canForkChat(chat);
  return {
    fork: () => void forkToNewWorkspace(chat, workspace, project),
    warm: () => {
      if (!working && !unavailable) warm(chat, workspace);
    },
    // An item disabled for a reason must still take the pointer, or its tooltip never shows.
    disabled: unavailable && !working,
    disabledReason: working ? "The agent is still working" : null,
  };
}
