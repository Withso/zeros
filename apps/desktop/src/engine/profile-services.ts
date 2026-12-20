import { AgentGateway } from "./agents/gateway";
import type { AgentGatewayOptions } from "./agents/types";
import { EngineCache } from "./cache";
import { startGitWatcher, type GitWatchChange, type GitWatcherOptions } from "./git/watch";
import { createNodePtyShell, createTerminalMirror } from "./pty/node-pty-spawn";
import { PtyService } from "./pty/service";
import { MessageRouter } from "./transport/router";
import { FileWatcher, type FileChangeHandler } from "./watcher";
import { WorkspaceService } from "./workspace/service";

/** One graph per engine process. WorkspaceService installs the profile's chat
 * and Git resolvers, so attaching a client must never construct it again. */
export function createProfileServices(root: string, changed: FileChangeHandler) {
  const cache = new EngineCache(root);
  const workspace = new WorkspaceService(root);
  return {
    cache, workspace, router: new MessageRouter(),
    watcher: new FileWatcher(root, cache, changed),
    pty: new PtyService(root, createNodePtyShell, createTerminalMirror),
    providers: (options: Omit<AgentGatewayOptions, "projectRoot">) =>
      new AgentGateway({ ...options, projectRoot: root }),
  };
}

export function watchProfileGit(
  workspace: Pick<WorkspaceService, "gitWatchTargets">,
  changed: (change: GitWatchChange) => void,
  options: GitWatcherOptions,
) {
  return startGitWatcher(() => workspace.gitWatchTargets(), changed, options);
}
