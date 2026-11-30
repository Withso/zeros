import { useState } from "react";
import { removeCloudProject, type CloudProject } from "../../platform/cloud-github-levels";
import { Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "../../shared/ui/primitives";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { ControlPlaneError } from "../team/control-plane";
import { SettingsGroup, SettingsPageSection, SettingsRow } from "./settings-ui";

const DELETE_EFFECT = "Its build is removed. Workspaces already created from it keep working.";

export function DeleteCloudProjectSection({ organizationId, project, active, disabled, onDeleted }: {
  organizationId: string;
  project: Pick<CloudProject, "id" | "name" | "canEdit" | "level">;
  active: boolean;
  disabled?: boolean;
  onDeleted(project: Pick<CloudProject, "id" | "level">): Promise<void>;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!project.canEdit) return null;

  const remove = async () => {
    if (busy || disabled || !active) return;
    setError(null);
    setBusy(true);
    try {
      await removeCloudProject(organizationId, project.id);
    } catch (cause) {
      setError(cause instanceof ControlPlaneError ? cause.message : "Could not delete the cloud project. Try again.");
      setBusy(false);
      return;
    }
    await onDeleted(project);
    setBusy(false);
    setConfirming(false);
  };

  return (
    <SettingsPageSection title="Delete project">
      <Dialog open={active && confirming} onOpenChange={open => {
        if (busy) return;
        setError(null);
        setConfirming(open);
      }}>
        <SettingsGroup>
          <SettingsRow label={`Delete ${project.name}`} hint={DELETE_EFFECT}>
            <DialogTrigger asChild>
              <Button variant="destructive-secondary" disabled={!active || disabled}>Delete project</Button>
            </DialogTrigger>
          </SettingsRow>
        </SettingsGroup>
        <DialogContent size="sm" showCloseButton={false} onEscapeKeyDown={event => { if (busy) event.preventDefault(); }}>
          <DialogHeader>
            <DialogTitle>{`Delete ${project.name}?`}</DialogTitle>
            <DialogDescription>{DELETE_EFFECT}</DialogDescription>
          </DialogHeader>
          {error && <MessageRow tone="error" role="alert">{error}</MessageRow>}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" disabled={busy}>Cancel</Button>
            </DialogClose>
            <Button variant="destructive" loading={busy} disabled={disabled} onClick={() => void remove()}>
              {busy ? "Deleting…" : "Delete project"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPageSection>
  );
}
