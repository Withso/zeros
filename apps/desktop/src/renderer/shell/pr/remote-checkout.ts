// A workspace on another computer as the shared pull request row, its shortcuts and the hover card read any other one.
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useRemoteActivity } from "../../features/remote-hosts/remote-activity";
import { useComputersActive } from "../../features/remote-hosts/computers-gate";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import type { PanelActions } from "../../platform/bridge/remote-panel-actions";
import { branchTarget } from "../../platform/bridge/remote-panel-requests";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { panelFailure, REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import type { Workspace } from "../../platform/git";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import { LatestGenerationFlight } from "../../shared/lib/latest-generation-flight";
import { isRemoteWorkspaceRow } from "../../state/remote-destination";
import { useRemoteChange } from "../../state/use-remote-change";
import { useGitRefreshKey } from "../use-git-refresh-key";
import type { PrIslandAction } from "./pr-status";
import { remotePullRequestAccount, useRemotePullRequest } from "./remote-pull-request";
import { useWorkspaceGitActionClaim } from "./workspace-git-action-claims";

interface Facts {
  /** The access they were read with. What it allowed counts for no other. */
  access: string;
  /** The GitHub repository that computer names for it. */
  github: string | null;
  /** The branch's name there. */
  head: string;
  /** What it merges into. Null on a computer that doesn't say. */
  base: string | null;
  /** The repository there has an origin. */
  origin: boolean;
  agentsPush: boolean;
  commit: boolean;
  publish: boolean;
  pull: boolean;
  merge: boolean;
  rename: boolean;
}

export interface RemoteCheckout {
  /** With its target branch and its pull request, where a Local workspace has them. */
  workspace: Workspace;
  originUrl: string | null;
  /** The branch's name on GitHub. */
  head: string;
  connected: boolean;
  /** That computer answered, and GitHub was asked for a pull request. */
  settled: boolean;
  /** Whose view of GitHub it is. */
  account: string;
  /** `git push` in a chat there reaches GitHub. */
  agentsPush: boolean;
  /** This person may publish from this workspace, so also merge its pull request as far as GitHub lets them. */
  publishes: boolean;
  renames: boolean;
  /** That computer can archive it now, for this person. */
  archives: boolean;
  /** Why this device can't do it now. */
  refusals: Partial<Record<"create" | "commit" | "push" | "pull", string>>;
}

/** A GitHub repository is its origin. For every other one, its branches say so; a computer that can't list them leaves it open. */
async function hasOrigin(host: PanelActions, github: string | null | undefined): Promise<boolean> {
  if (github || !await host.supports("git.remoteBranches", 1)) return true;
  return (await host.read<{ names: string[] }>("git.remoteBranches")).names.some(name => name.startsWith("origin/"));
}

async function readFacts(host: PanelActions, access: string): Promise<Facts> {
  const allowed = host.access();
  const [{ github, may }, push, fetch, merge, rename, target, origin] = await Promise.all([
    allowed, host.supports("git.push", 2), host.supports("git.fetch", 2), host.supports("git.merge", 2),
    host.supports("git.renameBranch", 1), branchTarget(host, { tracking: true }), allowed.then(({ github }) => hasOrigin(host, github)),
  ]);
  const commit = may.capabilities.includes("commit-local");
  return {
    access, github: github ?? null, head: target?.published ?? `zeros/${host.target.workspaceId}`, base: target?.base ?? null, origin, agentsPush: !!target?.agentsPush,
    commit: commit && may.agents, publish: push && fetch && !!github && may.capabilities.includes("push-publish"), pull: commit, merge, rename: rename && commit,
  };
}

const LIMIT = 200, AGAIN_MS = 2_000, TRIES = 4;
const facts = new KeyedAsyncCache<Facts>({ maxEntries: LIMIT }), reads = new LatestGenerationFlight<void>();
const asked = new Map<string, { state: string; number: number }>();

/** One read for all who show it, and another one after it when the access or the checkout changed meanwhile. */
function load(key: string, state: string, read: () => Promise<Facts>): Promise<void> {
  const last = asked.get(key), number = last?.state === state ? last.number : (last?.number ?? 0) + 1;
  asked.delete(key);
  asked.set(key, { state, number });
  if (asked.size > LIMIT) asked.delete(asked.keys().next().value!);
  return reads.run(key, number, async () => facts.setData(key, await read()));
}
const NO_PUBLISH = "This computer needs a GitHub repository and permission to publish.";
const NO_COMMIT = "This device needs permission to commit and run an agent.";
const NO_GITHUB = "Agents on this computer can't use GitHub.";

/** Null for every other workspace. `active`: reads there; otherwise it says what this window already knows. */
export function useRemoteCheckout(workspace: Workspace | null, active: boolean): RemoteCheckout | null {
  const enabled = useComputersActive(), account = remotePullRequestAccount();
  const row = enabled && workspace && isRemoteWorkspaceRow(workspace) && workspace.id === workspace.path ? workspace : null, id = row?.id ?? "";
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const access = useSyncExternalStore(onRemoteRouterChange, () => id && bridge ? bridge.accessKey(id) : "", () => "");
  const archives = useRemoteChange(id, "workspace.archive") === "yes";
  const connected = useSyncExternalStore(onRemoteRouterChange, () => !!id && !!bridge?.connected(id), () => false);
  const key = id && `${account}/${id}`, live = active && connected;
  const busy = !!useRemoteActivity(id), claimed = useWorkspaceGitActionClaim(id), refresh = useGitRefreshKey(row?.path, id, live);
  const known = useSyncExternalStore(
    useCallback(listener => key ? facts.subscribe(key, listener) : () => {}, [key]),
    () => key ? facts.peekSnapshot(key).data : undefined, () => undefined,
  );
  useEffect(() => {
    if (!live || !bridge) return;
    let current = true, tries = 0, timer: ReturnType<typeof setTimeout> | undefined;
    // A read that fails changes nothing: what was known stays, and it is asked for again a few times.
    const read = () => void load(key, `${access} ${refresh}`, async () => readFacts(bridge.panelHost(id), access))
      .catch(() => { if (current && ++tries < TRIES) timer = setTimeout(read, AGAIN_MS); });
    read();
    return () => { current = false; clearTimeout(timer); };
  }, [live, bridge, id, key, access, refresh]);
  const { pull, url, settled } = useRemotePullRequest(id, known?.github ?? null, known?.head ?? "", active && !!id, busy || !!claimed);
  return useMemo(() => {
    if (!row) return null;
    const away = !connected || known?.access !== access ? "Connect to the other computer first." : undefined;
    const publish = away ?? (known?.publish ? undefined : NO_PUBLISH), commit = away ?? (known?.commit ? undefined : NO_COMMIT);
    return {
      workspace: { ...row, baseBranch: known?.origin ? known.base ?? "" : "", prNumber: pull?.number ?? null, prState: pull?.state === "open" ? "ready" : pull?.state ?? null, prUrl: url },
      originUrl: known?.github ? `https://github.com/${known.github}` : null, head: known?.head ?? "", connected,
      // While that computer is away, nobody can ask it, and what is known has to do.
      settled: !!known && (settled || !known.github || !connected),
      account, agentsPush: !!known?.agentsPush, publishes: !!known?.publish, renames: !away && !!known?.rename, archives,
      refusals: {
        create: publish ?? (known?.base ? commit : "Update Zeros on that computer to create a pull request."), commit, push: publish,
        pull: publish ?? (!known?.pull ? panelFailure("capability-not-granted").message : known.merge ? undefined : REMOTE_UNSUPPORTED_MESSAGE),
      },
    };
  }, [row, known, access, account, archives, connected, pull, url, settled]);
}

/** Those of the row's actions that work for a workspace there. `read`: GitHub said which commits a change is about. `conflicts`: in its files, not only on GitHub. */
export function remoteActions(actions: readonly PrIslandAction[], { agentsPush, publishes, archives, refusals }: Pick<RemoteCheckout, "agentsPush" | "publishes" | "archives" | "refusals">, { read, conflicts }: { read: boolean; conflicts: boolean }): PrIslandAction[] {
  return actions.flatMap((action): PrIslandAction[] => {
    switch (action.kind) {
      case "commit-and-push": return [{ ...action, ...(!agentsPush && { label: "Commit" }), disabledReason: refusals.commit }];
      // The agent there gets the target branch from GitHub first.
      case "resolve": case "update-from-base": return [{ ...action, disabledReason: refusals.commit ?? (agentsPush || conflicts ? undefined : NO_GITHUB) }];
      case "push": case "pull": return [{ ...action, disabledReason: refusals[action.kind] }];
      case "ready-for-review": case "merge": case "merge-when-ready": case "cancel-auto-merge": return publishes && read ? [action] : [];
      case "archive": return archives ? [action] : [];
      case "show-checks": return [action];
      default: return [];
    }
  });
}
