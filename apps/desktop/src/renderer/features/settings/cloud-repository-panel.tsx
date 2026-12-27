import { useState } from "react";
import { Button, Input } from "../../shared/ui";
import { CodeTextarea } from "../../shared/ui/primitives";
import { MessageRow } from "../../shared/ui/primitives/message-row";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../shared/ui/primitives/tabs";
import { useRecoveringRead } from "../../state/use-recovering-read";
import { getCloudV2Computer } from "../../platform/cloud-v2";
import { useActiveOrganization, useTeams } from "../team/team-store";
import { usableCloudOrganization } from "../team/cloud-owner";
import { editableRepositories } from "./cloud-computer-model";
import { computers, computerKey, patchRepository, TYPING_SAVE_MS, useRecipeDraft, type CachedComputer } from "./cloud-computer-store";
import { CloudBehaviorSettings } from "./cloud-behavior-settings";
import { SettingsField, SettingsGroup, SettingsSection } from "./settings-ui";
import { BuildSecretsSection } from "./build-secrets-section";
import { useCloudProjectFor } from "./cloud-github-levels";

export type CloudRepositoryTab = "git" | "actions" | "environment";
export const CLOUD_REPOSITORY_TABS: ReadonlyArray<{ id: CloudRepositoryTab; label: string }> = [
  { id: "git", label: "Git" },
  { id: "actions", label: "Actions" },
  { id: "environment", label: "Environment" },
];

function setupCommandDescription(readyCopies: boolean, hasWorkspaceScript: boolean): string {
  if (hasWorkspaceScript) return readyCopies
    ? "Build validation command (e.g. pnpm install). New workspaces without a project build use the selected script below."
    : "Build validation command (e.g. pnpm install). Workspaces use the selected script below.";
  return readyCopies
    ? "Runs when the project is built and when a new workspace starts without a project build."
    : "Runs at each build and in each new workspace";
}

export function CloudRepositoryPanel({ repository, tab, onTabChange, onOpenComputer, surfaceActive = true, part }: {
  repository: string;
  tab: CloudRepositoryTab;
  onTabChange(tab: CloudRepositoryTab): void;
  onOpenComputer(): void;
  surfaceActive?: boolean;
  /** The unified project page shows one part (Git or Setup) without the tabs. */
  part?: "git" | "setup";
}) {
  // The organization, or Personal's own cloud with Pro (its owner manages it).
  const organization = usableCloudOrganization(useActiveOrganization());
  const { me } = useTeams();
  if (!organization || !me) return null;
  const canManage = organization.role === "owner" || organization.role === "admin";
  return <RepositoryScope key={computerKey(me.user.id, organization.id)} userId={me.user.id} organizationId={organization.id}
    canManage={canManage} repository={repository} tab={tab} onTabChange={onTabChange} onOpenComputer={onOpenComputer} active={surfaceActive} part={part} />;
}

function RepositoryScope({ userId, organizationId, canManage, repository, tab, onTabChange, onOpenComputer, active, part }: {
  userId: string; organizationId: string; canManage: boolean; repository: string; tab: CloudRepositoryTab;
  onTabChange(tab: CloudRepositoryTab): void; onOpenComputer(): void; active: boolean; part?: "git" | "setup";
}) {
  const key = computerKey(userId, organizationId);
  const computer = useRecoveringRead<CachedComputer>(computers, canManage ? key : null, () => getCloudV2Computer(organizationId),
    { enabled: active, maxAgeMs: 30_000 });
  const data = computer.data;
  const [error, setError] = useState<string | null>(null);
  // Per-repository edits share the organization recipe used by Cloud Computer.
  const draft = useRecipeDraft(organizationId, key, data, computer.refresh, setError);
  const builds = data?.builds ?? [];
  const activeBuild = builds.find(build => build.id === data?.activeBuildId);
  const configured = draft.local ?? data?.recipe?.repositories ?? editableRepositories(activeBuild);
  const row = configured.find(candidate => candidate.repository === repository);
  const locked = data?.recipeNeedsRefresh || builds[0]?.state === "queued" || builds[0]?.state === "building";
  const liveBranch = activeBuild?.recipe.repositories.find(candidate => candidate.repository.toLowerCase() === repository.toLowerCase())?.branch;
  // Projects: build secrets belong to the repository's one-repository project.
  const project = useCloudProjectFor(userId, organizationId, data?.readyCopies ? repository : null, active);
  const update = (patch: { ref?: string; setup?: string; setupScript?: string }) =>
    draft.edit(patchRepository(configured, repository, patch), TYPING_SAVE_MS);

  if (!canManage && part) return <SettingsSection title="Cloud Computer" description="Only owners and admins manage it." />;
  if (data && !row)
    return (
      <SettingsGroup>
        <div className="flex items-center justify-between gap-4">
          <p className="text-fg2 m-0 text-xs">This repository is no longer on the Cloud Computer.</p>
          <Button variant="secondary" onClick={onOpenComputer}>Open Cloud Computer</Button>
        </div>
      </SettingsGroup>
    );
  // With ready copies a save rebuilds just this repository's copy.
  const applyHint = data?.readyCopies ? "Saving builds this repository's project again." : "Changes apply after the next build.";
  const branch = (
    <SettingsGroup title="Start from" description={`New workspaces start from this branch. ${applyHint}`}>
      <SettingsField>
        <Input aria-label={`${repository} branch`} placeholder={`Branch or tag (default: ${liveBranch ?? "the repository's default"})`}
          value={row?.ref ?? ""} onChange={event => update({ ref: event.target.value })} disabled={locked || !row} />
      </SettingsField>
    </SettingsGroup>
  );
  const setup = (
    <SettingsGroup title="Setup" description={applyHint}>
      <CodeTextarea aria-label={`${repository} setup command`} value={row?.setup ?? ""} readOnly={locked || !row}
        offscreen={!active} onChange={value => update({ setup: value })} description={setupCommandDescription(!!data?.readyCopies, !!row?.setupScript)} />
      <label className="text-fg2 flex flex-col gap-1 text-xs">
        Workspace setup script (optional)
        <Input aria-label={`${repository} workspace setup script`} placeholder="scripts/setup.sh" maxLength={512}
          value={row?.setupScript ?? ""} onChange={event => update({ setupScript: event.target.value })} disabled={locked || !row} />
        <span className="text-fg3 text-3xxs">Tracked Bash script, relative to the repository. {data?.readyCopies
          ? "Runs once on each new disk that starts without a project build, after environment files are ready."
          : "Replaces the command in workspaces and runs once on each new disk, after environment files are ready."}</span>
      </label>
    </SettingsGroup>
  );
  const notices = <>
    {error && <MessageRow tone="error" role="alert" flush>{error}</MessageRow>}
    {computer.error && <MessageRow tone="error" role="alert" flush>Cloud Computer could not be refreshed.</MessageRow>}
  </>;
  if (part)
    return (
      <div className="flex flex-col gap-4" {...(!active ? { inert: "" } : {})} aria-hidden={!active || undefined}>
        {notices}
        {part === "git" ? branch : setup}
        {part === "setup" && data?.readyCopies && row && project?.canEdit && (
          <BuildSecretsSection ownerKey={key} organizationId={organizationId} projectId={project.id} active={active} disabled={locked} />
        )}
      </div>
    );
  return (
    <div className="flex flex-col gap-8" {...(!active ? { inert: "" } : {})} aria-hidden={!active || undefined}>
      {notices}
      <Tabs value={tab} onValueChange={value => onTabChange(value as CloudRepositoryTab)} className="flex flex-col gap-6">
        <div className="flex items-center justify-between gap-4">
          <TabsList aria-label={`${repository} settings`}>
            {CLOUD_REPOSITORY_TABS.map(item => <TabsTrigger key={item.id} value={item.id}>{item.label}</TabsTrigger>)}
          </TabsList>
          <Button variant="ghost" onClick={onOpenComputer}>Build on Cloud Computer</Button>
        </div>
        <TabsContent value="git">
          {canManage && branch}
          <CloudBehaviorSettings repository={repository} part="git" active={active && tab === "git"} />
        </TabsContent>
        <TabsContent value="actions">
          <div className="flex flex-col gap-8">
            <CloudBehaviorSettings repository={repository} part="prompts" active={active && tab === "actions"} />
            <CloudBehaviorSettings repository={repository} part="actions" active={active && tab === "actions"} />
          </div>
        </TabsContent>
        <TabsContent value="environment">
          {canManage ? setup : <SettingsSection title="Cloud Computer" description="Only owners and admins manage it." />}
        </TabsContent>
      </Tabs>
    </div>
  );
}
