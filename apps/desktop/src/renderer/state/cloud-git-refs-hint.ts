// A cloud workspace's pull_request catalog hint refreshes its Git refs through the shell's Git refresh bus. The state
// layer does not import the shell: the shell's always-mounted Git refresh coordinator registers the refresher.

type Refresher = (workspaceKey: string) => void;
let refresher: Refresher | null = null;

export function registerCloudGitRefsRefresher(next: Refresher): () => void {
  refresher = next;
  return () => { if (refresher === next) refresher = null; };
}

export function refreshCloudGitRefsFromHint(workspaceKey: string): void {
  refresher?.(workspaceKey);
}
