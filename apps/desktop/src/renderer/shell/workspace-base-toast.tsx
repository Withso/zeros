import { useRef, useState } from "react";
import { getActiveTeamId, subscribeActiveTeam } from "../features/team/active-team";
import { workspaceBaseRefresh } from "../platform/git";
import { documentIsForeground, observeForeground } from "../shared/lib/element-activity";
import { Button } from "../shared/ui/primitives/button";
import { toast } from "../shared/ui/primitives/elements";
import { selectActiveFolder, useWorkspaceStore } from "../state/workspace-store";
import { triggerGitRefresh } from "./use-git-refresh-key";

function Retry({ run }: { run: () => Promise<void> }) {
  const active = useRef(false);
  const [busy, setBusy] = useState(false);
  return <Button variant="primary" loading={busy} onClick={async () => {
    if (active.current) return;
    active.current = true;
    setBusy(true);
    try { await run(); }
    finally { active.current = false; setBusy(false); }
  }}>Try again</Button>;
}

// Keep the same bounded history as the engine’s creation receipts.
const shown = new Set<string>();

export async function observeBaseRefresh(created: { workspaceId: string; path: string; baseRefresh?: string }) {
  const { baseRefresh, workspaceId, path } = created;
  if (!baseRefresh || shown.has(workspaceId)) return;
  const owner = getActiveTeamId();
  const current = () => {
    const state = useWorkspaceStore.getState();
    return state.activePage === "workspace" && selectActiveFolder(state) === path && getActiveTeamId() === owner;
  };
  const read = async (retry: boolean) => {
    let result = await workspaceBaseRefresh(workspaceId, baseRefresh, retry);
    while (result.state === "pending" && current()) result = await workspaceBaseRefresh(workspaceId, baseRefresh, false);
    return result;
  };
  if (!current()) return;
  const result = await read(false).catch(() => null);
  if (!current() || result?.state !== "failed" || shown.has(workspaceId)) return;
  const { branch, days, name } = result;
  const id = `workspace-base-${baseRefresh}`;
  const dismiss = () => { unsubscribe(); toast.dismiss(id); };
  const checkOwner = () => { if (!current()) dismiss(); };
  const stopWorkspace = useWorkspaceStore.subscribe(checkOwner);
  const stopTeam = subscribeActiveTeam(checkOwner);
  let stopWaiting: (() => void) | undefined;
  function unsubscribe() {
    stopWaiting?.();
    stopWorkspace();
    stopTeam();
  }
  if (!documentIsForeground()) {
    stopWaiting = observeForeground(() => {
      if (!documentIsForeground()) return;
      unsubscribe();
      // Another window may have shown the warning while this one was hidden.
      if (current()) void observeBaseRefresh(created);
    });
    return;
  }
  shown.add(workspaceId);
  if (shown.size > 128) shown.delete(shown.values().next().value!);
  const retry = async () => {
    if (!current()) return;
    const next = await read(true).catch(() => null);
    if (next?.state === "updated" || next?.state === "has-work") triggerGitRefresh(path);
    if (next && next.state !== "failed") dismiss();
  };
  toast.info(`${name} starts from an older ${branch}`, {
    description: `Zeros couldn't download the latest ${branch}. This one is from ${days} ${days === 1 ? "day" : "days"} ago.`,
    actions: <Retry run={retry} />,
    id, duration: Infinity, onDismiss: unsubscribe,
  });
  void workspaceBaseRefresh(workspaceId, baseRefresh, false, true).catch(() => {});
}
