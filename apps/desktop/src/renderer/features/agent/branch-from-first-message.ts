// Settings › Git "Name branches after the task": a workspace's first message
// renames its numbered branch (`<prefix>/w-310`) to a name derived from the
// message (`<prefix>/fix-login-redirect-loop`), once, before the first push.
// Local asks the engine, which keeps any branch that is not the unpushed
// numbered placeholder. Cloud renames through the worker once the workspace is
// running, and the worker refuses a pushed branch or a taken name. A failure is
// quiet: the numbered name stays, as with the setting off.
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { isCloudWorkspace, parseCloudWorkspaceKey, cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { gitListBranches, gitRenameBranch, workspaceProposeBranchName, type Workspace } from "../../platform/git";
import { deriveBranchNameFromPrompt } from "../../shared/lib/branch-name";
import {
  canBackgroundSyncCloudWorkspace,
  cloudWorkspaceDocument,
  subscribeCloudWorkspaces,
} from "../../state/cloud-workspace-catalog";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { notifyWorkspacesChangedForIds, peekLiveWorkspaceUnion } from "../../state/use-projects";
import { findWorkspaceForFolder } from "../../state/workspace-resolution";
import { triggerGitRefresh } from "../../shell/use-git-refresh-key";
import { peekPersonalSettings } from "../settings/use-settings";

/** A new workspace's row can land just after its first send. */
const LOCAL_ROW_WAIT_MS = 10_000;
const LOCAL_ROW_POLL_MS = 500;
/** A new cloud workspace's first message is queued while its machine starts. */
const CLOUD_READY_WAIT_MS = 10 * 60_000;
const MAX_ATTEMPTED = 512;

/** Workspaces already handled in this window: one first message each. */
const attempted = new Set<string>();

export function nameBranchFromFirstMessageEnabled(effective: unknown): boolean {
  const git = effective && typeof effective === "object" ? (effective as { git?: unknown }).git : undefined;
  return !!git && typeof git === "object" && (git as Record<string, unknown>).name_branch_from_first_message === true;
}

/** A chat's first message: nothing sent before it, and the chat still unnamed. */
export function isFirstChatMessage(input: {
  messages: readonly AgentMessage[] | undefined;
  chatTitle: string | undefined;
  text: string;
  autoAction?: string;
}): boolean {
  if (input.autoAction || !input.text.trim() || /^\s*<(?:from_previous_chat|context_handoff)/.test(input.text)) return false;
  if (input.chatTitle !== undefined && input.chatTitle !== "Untitled" && input.chatTitle !== "New chat") return false;
  return !(input.messages ?? []).some(
    (message) => message.kind === "text" && message.role === "user" && !message.queued && !message.localNote,
  );
}

export interface BranchFromFirstMessageDeps {
  enabled: () => Promise<boolean>;
  localWorkspace: (folder: string) => Workspace | null;
  proposeLocal: typeof workspaceProposeBranchName;
  cloudReady: (folder: string) => Promise<{ workspaceId: string } | null>;
  checkedOutBranch: (key: string) => Promise<string | null>;
  rename: typeof gitRenameBranch;
  refreshed: (folder: string, workspaceId: string, cloud: boolean) => void;
  wait: (ms: number) => Promise<void>;
}

const defaultDeps: BranchFromFirstMessageDeps = {
  enabled: async () => nameBranchFromFirstMessageEnabled(peekPersonalSettings()?.effective),
  localWorkspace: (folder) => findWorkspaceForFolder(folder, peekLiveWorkspaceUnion()),
  proposeLocal: workspaceProposeBranchName,
  cloudReady: waitForRunningCloudWorkspace,
  checkedOutBranch: async (key) => (await gitListBranches(key)).find((branch) => branch.isCheckedOut)?.name ?? null,
  rename: gitRenameBranch,
  refreshed: (folder, workspaceId, cloud) => {
    triggerGitRefresh(folder);
    if (!cloud) notifyWorkspacesChangedForIds([workspaceId]);
  },
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Fire and forget from the send path; never delays or fails the send. */
export function nameBranchFromFirstMessage(
  args: { folder: string | null | undefined; prompt: string },
  deps: BranchFromFirstMessageDeps = defaultDeps,
): Promise<void> {
  const { folder, prompt } = args;
  if (!folder || !deriveBranchNameFromPrompt(prompt)) return Promise.resolve();
  return (isCloudWorkspace(folder) ? nameCloudBranch(folder, prompt, deps) : nameLocalBranch(folder, prompt, deps)).catch(() => {});
}

function claim(key: string): boolean {
  if (attempted.has(key)) return false;
  if (attempted.size >= MAX_ATTEMPTED) attempted.delete(attempted.values().next().value!);
  attempted.add(key);
  return true;
}

async function nameLocalBranch(folder: string, prompt: string, deps: BranchFromFirstMessageDeps): Promise<void> {
  let workspace = deps.localWorkspace(folder);
  for (let waited = 0; !workspace && waited < LOCAL_ROW_WAIT_MS; waited += LOCAL_ROW_POLL_MS) {
    await deps.wait(LOCAL_ROW_POLL_MS);
    workspace = deps.localWorkspace(folder);
  }
  if (!workspace || isLocalMainWorkspace(workspace) || workspace.placement === "cloud" || workspace.number == null) return;
  if (!claim(workspace.id) || !(await deps.enabled())) return;
  const result = await deps.proposeLocal({ workspaceId: workspace.id, prompt });
  if (result.renamed) deps.refreshed(workspace.path, workspace.id, false);
}

async function nameCloudBranch(folder: string, prompt: string, deps: BranchFromFirstMessageDeps): Promise<void> {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return;
  const key = cloudWorkspaceKey(target);
  if (!claim(key) || !(await deps.enabled())) return;
  const ready = await deps.cloudReady(folder);
  if (!ready) return;
  const current = await deps.checkedOutBranch(key);
  // The control plane's own name, `<prefix><name>-<first 8 of the id>`; a continued or renamed branch never ends so.
  if (!current || !current.endsWith(`-${ready.workspaceId.slice(0, 8)}`)) return;
  const name = deriveBranchNameFromPrompt(prompt);
  if (!name) return;
  const renamed = await deps.rename({ workspaceId: key, newName: name, expectedBranch: current, unpublishedOnly: true });
  if (renamed && renamed !== current) deps.refreshed(folder, key, true);
}

/** Resolves when the workspace runs; null when it never will, holds several repositories, or has a pull request. */
function waitForRunningCloudWorkspace(folder: string): Promise<{ workspaceId: string } | null> {
  const target = parseCloudWorkspaceKey(folder);
  if (!target) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let stop = () => {};
    const finish = (value: { workspaceId: string } | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const check = () => {
      const doc = cloudWorkspaceDocument(target);
      if (!doc || doc.deletedAt !== null || !doc.capabilities.canWrite || (doc.repositories?.length ?? 0) > 1 || doc.github?.prNumber != null)
        return finish(null);
      if (canBackgroundSyncCloudWorkspace(target)) finish({ workspaceId: doc.id });
    };
    const timer = setTimeout(() => finish(null), CLOUD_READY_WAIT_MS);
    stop = subscribeCloudWorkspaces(check);
    check();
  });
}

export function resetBranchFromFirstMessageForTests(): void {
  attempted.clear();
}
