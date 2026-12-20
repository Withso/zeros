// Add a run action from the Run tab without leaving the workspace. Cloud
// workspaces save it to their private settings file in the VM (the worker's
// settings.write); the card and save rules are the Run actions editor's.

import { useMemo, useState } from "react";
import { parseRunActions } from "@zeros/protocol/run-actions";
import { Button } from "../../shared/ui";
import {
  Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";
import { EmptyStateError } from "../../shared/ui/layout/empty-state";
import { DEFAULT_RUN_ICON } from "../../shared/ui/icon-registry";
import { parseRemote } from "../../shell/pr/github-url";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { useProjects } from "../../state/use-projects";
import { useResolvedSettings, useSettingsLayer } from "../settings/use-settings";
import {
  ActionCard, findDuplicateActionName, mintActionId, toDraft, toTomlTable, withSingleDefault, type ActionDraft,
} from "./run-actions-section";

/** This Mac's folder of the same GitHub repository, whose run actions can be copied. */
export function useLocalCopyRoot(repository: string | undefined): string | undefined {
  const { projects } = useProjects();
  return useMemo(() => {
    if (!repository) return undefined;
    const wanted = repository.toLowerCase();
    return projects.find((project) => {
      if (isCloudWorkspace(project.repoRoot)) return false;
      const remote = parseRemote(project.originUrl);
      return !!remote && `${remote.owner}/${remote.repo}`.toLowerCase() === wanted;
    })?.repoRoot;
  }, [projects, repository]);
}

export function RunActionDialog({
  open,
  onOpenChange,
  root,
  localRoot,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The settings root the Run tab resolves its actions from. */
  root: string;
  localRoot?: string;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md">
        <RunActionDialogBody root={root} localRoot={localRoot} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}

function RunActionDialogBody({ root, localRoot, onDone }: { root: string; localRoot?: string; onDone: () => void }) {
  const layer = useSettingsLayer("repo-local", root);
  const resolved = useResolvedSettings(root);
  const local = useResolvedSettings(localRoot, undefined, !!localRoot);
  const saved = useMemo(() => {
    const raw = (layer.layer?.doc as { scripts?: { run_actions?: unknown } } | undefined)?.scripts?.run_actions;
    return Array.isArray(raw) ? parseRunActions({ run_actions: raw }).map(toDraft) : [];
  }, [layer.layer?.doc]);
  const localActions = useMemo(
    () => (localRoot ? parseRunActions(local.resolved?.effective.scripts).map(toDraft) : []),
    [localRoot, local.resolved],
  );
  const [edited, setDraft] = useState<ActionDraft>(() => ({
    id: mintActionId(), name: "", command: "", icon: DEFAULT_RUN_ICON, runOnCreate: false, isDefault: false,
  }));
  const [saving, setSaving] = useState(false);
  // A save replaces the whole list, so it waits for the saved one.
  const busy = saving || !layer.layer;
  const savedDefault = saved.find((action) => action.isDefault)?.id;
  // The first action is the default whatever its switch says.
  const draft = { ...edited, isDefault: edited.isDefault || (!!layer.layer && !savedDefault) };

  const save = async (next: ActionDraft[], done: string, failed: string) => {
    setSaving(true);
    try {
      await layer.write({ scripts: { run_actions: next.map(toTomlTable), run: null } });
      resolved.refresh();
      toast.success(done);
      onDone();
    } catch {
      toast.error(failed);
    } finally {
      setSaving(false);
    }
  };

  const saveDraft = () => {
    const name = draft.name.trim();
    if (busy || !name || !draft.command.trim()) return;
    const duplicate = findDuplicateActionName([...saved, draft]);
    if (duplicate) {
      toast.error(`A run action named “${duplicate}” already exists`);
      return;
    }
    void save(
      withSingleDefault([...saved, draft], draft.isDefault ? draft.id : savedDefault),
      `${name} saved`,
      `Couldn't save ${name}`,
    );
  };

  const copyFromMac = () => {
    if (busy) return;
    const names = new Set(saved.map((action) => action.name.trim().toLowerCase()));
    const ids = new Set(saved.map((action) => action.id));
    const copied = localActions.filter((action) => !ids.has(action.id) && !names.has(action.name.trim().toLowerCase()));
    if (copied.length === 0) {
      toast.success("Run actions already copied");
      onDone();
      return;
    }
    void save(
      withSingleDefault([...saved, ...copied], savedDefault ?? copied.find((action) => action.isDefault)?.id),
      copied.length === 1 ? "Copied 1 run action" : `Copied ${copied.length} run actions`,
      "Couldn't copy run actions",
    );
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>Add run action</DialogTitle>
        <DialogDescription>Private to you in this workspace.</DialogDescription>
      </DialogHeader>
      <DialogBody className="flex flex-col gap-3">
        {layer.error && !layer.layer && <EmptyStateError>{layer.error}</EmptyStateError>}
        <ActionCard
          projectId="run-action-dialog"
          draft={draft}
          busy={busy}
          onChange={(patch) => setDraft((current) => ({ ...current, ...patch }))}
          onMakeDefault={() => setDraft((current) => ({ ...current, isDefault: true }))}
          onSave={saveDraft}
        />
      </DialogBody>
      {localActions.length > 0 && (
        <DialogFooter>
          <Button variant="ghost" onClick={copyFromMac} disabled={busy}>
            Copy from this Mac
          </Button>
        </DialogFooter>
      )}
    </>
  );
}
