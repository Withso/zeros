import { useState } from "react";
import { removeCloudProject, type CloudProject } from "../../platform/cloud-github-levels";
import { Button, Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger, Tooltip } from "../../shared/ui/primitives";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { ControlPlaneError } from "../team/control-plane";
import { getOrganizationStoreGeneration } from "../team/team-store";
import { SettingsGroup, SettingsPageSection, SettingsRow } from "./settings-ui";

export function DeleteCloudProjectSection({ organization, project, active, disabled, matchedMacFolder, onDeleted, onDeleteFailed }: {
  organization: { id: string; name: string };
  project: Pick<CloudProject, "id" | "name" | "canEdit" | "level">;
  active: boolean;
  disabled?: boolean;
  matchedMacFolder?: boolean;
  onDeleted(project: Pick<CloudProject, "id" | "level">): void;
  onDeleteFailed(): void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!project.canEdit) return null;
  const removal = project.level === "organization"
    ? `Removes it for everyone in ${organization.name}, with its build and build secrets.`
    : "Removes your project with its build and build secrets.";
  const hint = `${removal} Workspaces already created from it keep working.${matchedMacFolder ? " Your Mac folder isn't affected." : ""}`;

  const remove = async () => {
    if (busy || disabled || !active) return;
    const account = getOrganizationStoreGeneration();
    setError(null);
    setBusy(true);
    try {
      await removeCloudProject(organization.id, project.id);
    } catch (cause) {
      if (!(cause instanceof ControlPlaneError && cause.status === 404)) {
        setError(cause instanceof ControlPlaneError ? cause.message : "Could not delete the cloud project. Try again.");
        setBusy(false);
        if (account === getOrganizationStoreGeneration()) onDeleteFailed();
        return;
      }
    }
    setBusy(false);
    setConfirming(false);
    if (account === getOrganizationStoreGeneration()) onDeleted(project);
  };

  return (
    <SettingsPageSection title="Delete project">
      <Dialog open={active && confirming} onOpenChange={open => {
        if (busy) return;
        setError(null);
        setConfirming(open);
      }}>
        <SettingsGroup>
          <SettingsRow label={`Delete ${project.name}`} hint={hint}>
            <DialogTrigger asChild>
              <Button variant="destructive-secondary" disabled={!active || disabled}>Delete cloud project</Button>
            </DialogTrigger>
          </SettingsRow>
        </SettingsGroup>
        <DialogContent size="sm" showCloseButton={false} onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onSubmitShortcut={() => void remove()} submitDisabled={busy || disabled}>
          <DialogHeader>
            <DialogTitle>{`Delete ${project.name}?`}</DialogTitle>
            <DialogDescription>{hint}</DialogDescription>
          </DialogHeader>
          {error && <DialogBody><MessageRow tone="error" role="alert" flush>{error}</MessageRow></DialogBody>}
          <DialogFooter>
            <DialogClose asChild>
              <Button variant="ghost" disabled={busy}>Cancel</Button>
            </DialogClose>
            <Tooltip label="Delete cloud project" shortcut="⌘↩">
              <Button variant="destructive" loading={busy} disabled={disabled} onClick={() => void remove()} aria-keyshortcuts="Meta+Enter Control+Enter">
                {busy ? "Deleting…" : "Delete cloud project"}
              </Button>
            </Tooltip>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsPageSection>
  );
}
