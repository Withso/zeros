import {
  gitCreateBranchFrom,
  gitFetch,
  gitListBranches,
  gitListRemoteBranches,
  workspaceContinueOnNewBranch,
  type Workspace,
} from "../../platform/git";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import {
  deliverTextAttachmentToChat,
  type LiveTextAttachmentInput,
} from "../../features/agent/composer-text-attachment-delivery";
import { isSideChat } from "../../features/agent/side-chat-seeds";
import { useWorkspaceStore, type ChatThread } from "../../state/store";
import { chatFolderFor, repositoryFolderOf } from "../../state/workspace-repositories";
import { folderIsWithinRoot } from "../../state/workspace-resolution";
import { toast } from "../../shared/ui/primitives/elements";

export interface ContinueOutcome {
  branch: string;
  conflicts: string[];
  /** Absent from older engines. */
  startCommit?: string;
}

export interface ContinueNoteInput {
  previousBranch: string;
  branch: string;
  baseBranch: string;
  /** The merged pull request the workspace leaves behind, when known. */
  mergedPr?: number | null;
  startCommit?: string;
  conflicts: readonly string[];
  /** Which repository of a workspace of several moved. */
  repositoryFolder?: string | null;
}

const MAX_NOTE_CONFLICTS = 20;

/** The short context note staged for the agent's next message. */
export function buildContinueNote(input: ContinueNoteInput): string {
  const start = input.startCommit ? ` at ${input.startCommit.slice(0, 7)}` : "";
  const lines = [
    `${input.repositoryFolder ? `The repository in \`${input.repositoryFolder}/\`` : "This workspace"} moved to a new branch.`,
    ...(input.mergedPr != null ? [`- PR #${input.mergedPr} was merged into ${input.baseBranch}.`] : []),
    `- Now on ${input.branch}, started from ${input.baseBranch}${start}.`,
    `- The previous branch ${input.previousBranch} is kept.`,
  ];
  if (input.conflicts.length > 0) {
    const shown = input.conflicts.slice(0, MAX_NOTE_CONFLICTS);
    const more = input.conflicts.length - shown.length;
    lines.push(
      `- Carried edits conflict in: ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}. Resolve the conflict markers first.`,
    );
  }
  lines.push("Treat the earlier pull request as finished; new work goes on this branch.");
  return lines.join("\n");
}

/** One pill per workspace: a second Continue replaces the earlier note. */
export function continueNoteAttachment(
  workspaceId: string,
  input: ContinueNoteInput,
): LiveTextAttachmentInput {
  return {
    sourceKey: `continue-note:${workspaceId}`,
    name: "new-branch.txt",
    label: `On ${input.branch}`,
    text: buildContinueNote(input),
  };
}

/** The active chat when it is one of this workspace's agent chats, else the
 * workspace's most recently updated one. */
export function pickContinueNoteChat(
  chats: readonly ChatThread[],
  activeChatId: string | null,
  workspacePath: string,
): string | null {
  const eligible = (chat: ChatThread) =>
    !chat.archived &&
    chat.kind !== "terminal" &&
    !isSideChat(chat) &&
    folderIsWithinRoot(chat.folder, chatFolderFor(workspacePath));
  const active = chats.find((chat) => chat.id === activeChatId);
  if (active && eligible(active)) return active.id;
  let latest: ChatThread | null = null;
  for (const chat of chats) {
    if (eligible(chat) && (!latest || chat.updatedAt > latest.updatedAt)) latest = chat;
  }
  return latest?.id ?? null;
}

/** Stage the note in the workspace's chat; returns whether a chat took it. */
export function stageContinueNote(
  workspace: Pick<Workspace, "id" | "path">,
  input: ContinueNoteInput,
  { chats, activeChatId }: { chats: readonly ChatThread[]; activeChatId: string | null } = useWorkspaceStore.getState(),
): boolean {
  const chatId = pickContinueNoteChat(chats, activeChatId, workspace.path);
  if (!chatId) return false;
  deliverTextAttachmentToChat(chatId, continueNoteAttachment(workspace.id, { ...input, repositoryFolder: repositoryFolderOf(workspace.path) }));
  return true;
}

/** `name-2`, `name-3`… from the current branch, skipping names already taken.
 * A `-N` suffix is treated as an earlier Continue only while its stem branch
 * still exists, so a name that merely ends in a number keeps it. */
export function nextContinueBranchName(
  current: string,
  taken: Iterable<string>,
): string {
  const used = new Set(taken);
  const earlier = /^(.+)-\d+$/.exec(current)?.[1];
  const stem = earlier && used.has(earlier) ? earlier : current;
  for (let n = 2; ; n += 1) {
    const candidate = `${stem}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Cloud supports Continue for a workspace of one repository; several
 * repositories have no single branch to move. */
export function canContinueOnNewBranch(workspace: Pick<Workspace, "path" | "repositories">): boolean {
  return !isCloudWorkspace(workspace.path) || (workspace.repositories?.length ?? 0) < 2;
}

/** Same workspace and chats, fresh branch from the latest target. Local uses
 * the engine operation; a cloud worker fetches and switches to a new branch at
 * the target's tip, and its checkout report clears the PR fields. */
export async function continueWorkspaceOnNewBranch(
  workspace: Pick<Workspace, "id" | "path" | "branch" | "baseBranch">,
  options: { baseBranch?: string; mergedSha?: string } = {},
): Promise<ContinueOutcome> {
  const baseBranch = options.baseBranch ?? workspace.baseBranch;
  if (!isCloudWorkspace(workspace.path)) {
    const res = await workspaceContinueOnNewBranch({
      workspaceId: workspace.id,
      baseBranch,
      mergedSha: options.mergedSha,
    });
    return { branch: res.branch, conflicts: res.conflicts ?? [], ...(res.startCommit ? { startCommit: res.startCommit } : {}) };
  }
  if (!baseBranch || baseBranch === workspace.branch) {
    throw new Error("Choose the workspace's target branch before continuing.");
  }
  await gitFetch({ workspaceId: workspace.id });
  const [remote, local] = await Promise.all([
    gitListRemoteBranches(workspace.id),
    gitListBranches(workspace.id),
  ]);
  const target = remote.find((branch) => branch.name === baseBranch);
  if (!target) throw new Error(`Couldn't find ${baseBranch} on the remote.`);
  const branch = nextContinueBranchName(
    workspace.branch,
    [...local, ...remote].map((entry) => entry.name),
  );
  // The commit, not origin/<base>: starting at a remote-tracking ref would make
  // the new branch track the target, so status and Push would compare to it.
  await gitCreateBranchFrom({
    workspaceId: workspace.id,
    sourceBranch: target.tipSha,
    newBranchName: branch,
  });
  return { branch, conflicts: [], startCommit: target.tipSha };
}

/** Carried edits the target also changed come back as conflicts. */
export function toastContinued(res: ContinueOutcome, noted: boolean): void {
  const note = noted ? " A note for the agent is in the composer." : "";
  if (res.conflicts.length > 0) {
    toast.warning(`Continuing on ${res.branch} with conflicts`, {
      description: `${res.conflicts.length} file(s) have conflict markers — resolve them in the worktree. Your previous edits are also in the Git stash list.${note}`,
    });
  } else {
    toast.success(`Continuing on ${res.branch}`, noted ? { description: note.trim() } : undefined);
  }
}
