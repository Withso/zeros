import { CloudRepositoryPicker, type CloudRepositorySelection } from "../../features/settings/cloud-repository-picker";
// ──────────────────────────────────────────────────────────
// Open GitHub project dialog
// ──────────────────────────────────────────────────────────
//
// Triggered from Repository panel's "Add repository" dropdown → Open GitHub
// project. Clones a remote URL into <parent-folder>/<derived-name>
// and registers it as a project.

import React, { useEffect, useMemo, useRef, useState } from "react";


import { Button, GithubIcon, Input } from "../../shared/ui";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import { toast } from "../../shared/ui/primitives/elements";

import {
  dialogPickFolder,
  listWorkspaceClones,
  isGitErrorShape,
  workspaceInspectFolder,
} from "../../platform/git";
import {
  notifyProjectsChanged,
  notifyWorkspacesChanged,
} from "../../state/use-projects";
import { normalizeProjectRoot, upsertProject } from "../../state/projects-store";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { getActiveOrganizationSnapshot, getOrganizationStoreGeneration, useActiveOrganization, useTeams } from "../../features/team/team-store";
import { cloudOrganizationFor } from "../../features/team/cloud-owner";
import { cloudCreateSeatReason } from "../../features/team/organization-capabilities";
import { UpgradeToProButton } from "../../features/team/organization-plan";
import { parseRemote } from "../pr/github-url";
import { createCloudWorkspaceDocument } from "../../platform/cloud-workspaces";
import { useCloudBranchPrefix } from "../../features/settings/use-cloud-branch-prefix";
import { useCloudCreateAvailability } from "../dispatcher/cloud-create";
import { CloudComputerV2CreateNotice, useCloudComputerV2CreateGate } from "../../features/settings/cloud-computer-v2-create-gate";
import { acceptCloudWorkspaceDocument, cloudProjectForFolder } from "../../state/cloud-workspace-catalog";
import { cloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { useWorkspaceDispatch } from "../../state/store";
import { spawnPreparedDefaultChat } from "../../state/spawn-default-chat";
import { useOrganizationCloudPaused } from "../../features/team/cloud-workspace-pause";
import { cloneErrorGuidance, sameRepository } from "./clone-error-guidance";
import { useOpenGithubSettings } from "../../features/settings/use-open-github-settings";
import { CloneLine, useLocalClone } from "./local-clone";
import { LocalGithubRepositories } from "./local-github-repositories";
import { rememberParentFolder, useParentFolder } from "./project-parent-folder";

interface OpenGithubProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloned?: (args: { repoRoot: string }) => void;
  /** Create's This Mac side: clone onto this Mac under any owner. */
  local?: boolean;
  /** A project's "Clone to this Mac" names its repository. */
  initialUrl?: string;
}

const URL_HINT_RE = /^(?:[A-Za-z0-9_-]+@|https?:\/\/)\S+/;

/** Best-effort: derive the directory name the clone will produce so the
 *  user sees a preview of the final path. Matches the engine's
 *  deriveCloneDirName logic. */
function previewDirName(url: string): string {
  const sshMatch = url.match(/^[^@]+@[^:]+:(.+?)(?:\.git)?$/);
  if (sshMatch) {
    const last = sshMatch[1].split("/").filter(Boolean).pop();
    if (last) return last;
  }
  const httpMatch = url.match(/^https?:\/\/[^/]+\/(.+?)(?:\.git)?$/);
  if (httpMatch) {
    const last = httpMatch[1].split("/").filter(Boolean).pop();
    if (last) return last;
  }
  return "";
}

/** The folder a clone would create, when it already holds this repository. */
async function existingCopy(parentFolder: string, url: string): Promise<string | null> {
  const name = previewDirName(url);
  if (!name) return null;
  const target = `${parentFolder.trim().replace(/\/+$/, "")}/${name}`;
  try {
    const inspect = await workspaceInspectFolder(target);
    // Only a primary checkout of the same repository, not a folder inside
    // another repository or a linked worktree.
    const own = inspect.isRepo && !inspect.isWorktree && inspect.mainRoot !== null &&
      normalizeProjectRoot(inspect.mainRoot) === normalizeProjectRoot(target);
    return own && sameRepository(inspect.originUrl, url) ? target : null;
  } catch {
    return null;
  }
}

export function OpenGithubProjectDialog(props: OpenGithubProjectDialogProps) {
  if (useOrganizationCloudPaused()) return null;
  return <ActiveOpenGithubProjectDialog {...props} />;
}

function ActiveOpenGithubProjectDialog(props: OpenGithubProjectDialogProps) {
  const organization = useActiveOrganization();
  const { me } = useTeams();
  const scope = JSON.stringify([me?.user.id, organization?.id]);
  const clone = useLocalClone(props.open && (props.local || !cloudOrganizationFor(organization)));
  const previous = useRef(scope);
  useEffect(() => {
    if (scope !== previous.current) clone.hide();
    previous.current = scope;
  }, [scope]);
  const checked = useRef(false);
  useEffect(() => {
    if (checked.current) return;
    checked.current = true;
    void listWorkspaceClones().then(items => {
      for (const { parentFolder, url, resumeId } of items) {
        void clone.start({
          parentFolder, url, name: previewDirName(url),
          open: (repoRoot, _foreground, originUrl) => registerClone(repoRoot, parentFolder, originUrl, props.onCloned),
          fail: async () => {},
        }, true, resumeId);
      }
    }).catch(() => {});
  }, []);
  return <ScopedOpenGithubProjectDialog key={scope} {...props} clone={clone} />;
}

function registerClone(repoRoot: string, parentFolder: string, originUrl: string, onCloned: OpenGithubProjectDialogProps["onCloned"]) {
  rememberParentFolder(parentFolder);
  upsertProject({ repoRoot, originUrl });
  notifyProjectsChanged();
  notifyWorkspacesChanged();
  onCloned?.({ repoRoot });
}

function ScopedOpenGithubProjectDialog({
  clone,
  open,
  onOpenChange,
  onCloned,
  local = false,
  initialUrl = "",
}: OpenGithubProjectDialogProps & { clone: ReturnType<typeof useLocalClone> }) {
  const [url, setUrl] = useState("");
  const [repositories, setRepositories] = useState<CloudRepositorySelection[]>([]);
  const [fixtureOnly, setFixtureOnly] = useState(false);
  const { me } = useTeams();
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [cloudBusy, setBusy] = useState(false);
  const organization = useActiveOrganization();
  // An organization, or the Personal entry with its account's Personal cloud.
  const cloud = Boolean(cloudOrganizationFor(organization)) && !local;
  const busy = cloud ? cloudBusy : !!clone.progress;
  const [parentFolder, setParentFolder] = useParentFolder(open && !cloud);
  const source = useMemo(() => parseRemote(url.trim()), [url]);
  const availability = useCloudCreateAvailability(open && cloud);
  const computer = useCloudComputerV2CreateGate(open && cloud);
  const branchPrefix = useCloudBranchPrefix(open && cloud);
  // v2 forks the organization's live Cloud Computer, so only a repository it
  // has installed can become a cloud workspace.
  const installed = source?.host === "github.com"
    ? computer.repositories?.find(row => row.id === `${source.owner}/${source.repo}`.toLowerCase()) ?? null
    : null;
  const candidate = repositories[0];
  const selectedFixture = fixtureOnly && source?.host === "github.com" && candidate?.private &&
    /^zeros-dev-tester-[12]$/.test(candidate.owner) && candidate.name === "zd-fixture-1" &&
    candidate.owner === source.owner.toLowerCase() && candidate.name === source.repo.toLowerCase()
    ? candidate : null;
  const cloudReason = cloud
    ? availability.reason ?? (selectedFixture ? null : computer.reason ??
      (source?.host === "github.com" && computer.repositories && !installed ? "Add this repository to your Cloud Computer first." : null))
    : null;
  const dispatch = useWorkspaceDispatch();
  const openGithubSettings = useOpenGithubSettings();
  const cloudIntent = useRef<{ fingerprint: string; key: string; repository: { owner: string; name: string }; branchPrefix: string | null | undefined } | null>(null);

  useEffect(() => {
    if (!open) return;
    setUrl(initialUrl);
    setRepositories([]);
    setFixtureOnly(false);
    setBusy(false);
  }, [open, initialUrl]);

  const urlIsValid = cloud ? parseRemote(url.trim())?.host === "github.com" : URL_HINT_RE.test(url.trim());
  const dirName = useMemo(() => previewDirName(url.trim()), [url]);
  const fullPath =
    parentFolder.trim() && dirName ? `${parentFolder.trim()}/${dirName}` : "";

  const handleBrowse = async () => {
    const picked = await dialogPickFolder({
      title: "Pick a parent folder",
      defaultPath: parentFolder,
    });
    if (picked) setParentFolder(picked);
  };

  const handleClone = async () => {
    if (!open || busy || !urlIsValid || cloudReason || (!cloud && !parentFolder.trim())) return;
    const owner = getActiveOrganizationSnapshot();
    if (owner?.id !== organization?.id) return;
    if (!cloud) {
      return clone.start({
        url: url.trim(), parentFolder: parentFolder.trim(), name: dirName,
        open: (repoRoot, foreground, originUrl) => {
          registerClone(repoRoot, parentFolder.trim(), originUrl, onCloned);
          if (foreground) onOpenChange(false);
        },
        fail: async err => {
          if (!mounted.current) return;
          if (isGitErrorShape(err) && err.code === "WORKSPACE_ALREADY_EXISTS") {
            const existing = await existingCopy(parentFolder, url.trim());
            if (!mounted.current) return;
            if (existing) {
              toast("This repository is already cloned here", {
                description: existing,
                action: {
                  label: "Open it",
                  onClick: () => {
                    onCloned?.({ repoRoot: existing });
                    onOpenChange(false);
                  },
                },
              });
              return;
            }
          }
          const guidance = cloneErrorGuidance(err, "local", url);
          if (!guidance) {
            if (isGitErrorShape(err) && err.code === "WORKSPACE_ALREADY_EXISTS") {
              toast.error(`Couldn't clone repository: ${err.message}`, { description: err.remediation });
            } else toast.error("Couldn't clone repository");
            return;
          }
          const fix = guidance.fix;
          toast.error("Couldn't clone repository", {
            description: guidance.description,
            ...(fix?.kind === "use-https"
              ? { action: { label: "Use HTTPS instead", onClick: () => { if (mounted.current) setUrl(fix.url); } } }
              : fix?.kind === "open-github-settings"
                ? { action: { label: "Open GitHub settings", onClick: () => { onOpenChange(false); openGithubSettings(); } } }
                : {}),
          });
        },
      });
    }
    setBusy(true);
    try {
      const cloudOwner = cloudOrganizationFor(owner);
      if (cloudOwner && !local) {
        const epoch = getOrganizationStoreGeneration();
        if (source?.host !== "github.com") throw new Error("Choose a GitHub repository.");
        const fingerprint = JSON.stringify([epoch, cloudOwner.id, source.owner.toLowerCase(), source.repo.toLowerCase()]);
        if (cloudIntent.current?.fingerprint !== fingerprint) {
          const chosen = selectedFixture ?? installed;
          if (!chosen) throw new Error("Add this repository to your Cloud Computer first.");
          // A retry under this key sends the same request, prefix included.
          cloudIntent.current = { fingerprint, key: crypto.randomUUID(), repository: { owner: chosen.owner, name: chosen.name }, branchPrefix };
        }
        const intent = cloudIntent.current;
        const workspace = await createCloudWorkspaceDocument({ organizationId: cloudOwner.id,
          repository: intent.repository, idempotencyKey: intent.key, onNotice: text => toast.info(text),
          ...(intent.branchPrefix !== undefined ? { branchPrefix: intent.branchPrefix } : {}) });
        if (epoch !== getOrganizationStoreGeneration()) return;
        acceptCloudWorkspaceDocument(workspace);
        cloudIntent.current = null;
        const folder = cloudWorkspaceKey({ organizationId: workspace.organizationId, workspaceId: workspace.id });
        const project = cloudProjectForFolder(folder);
        if (cloudOrganizationFor(getActiveOrganizationSnapshot())?.id === cloudOwner.id && project) {
          spawnPreparedDefaultChat({ folder, repoRoot: project.repoRoot, dispatch });
        } else {
          toast.success(`Cloud workspace created in ${owner!.name}`);
        }
        notifyProjectsChanged();
        notifyWorkspacesChanged();
        if (mounted.current) onOpenChange(false);
        return;
      }
    } catch (err: unknown) {
      if (!mounted.current) return;
      if (isGitErrorShape(err)) {
        toast.error(`Couldn't clone repository: ${err.message}`, {
          description: err.remediation ?? undefined,
        });
      } else {
        toast.error(
          `Couldn't open repository: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const canSubmit = open && urlIsValid && !cloudReason && (cloud || parentFolder.trim().length > 0) && !busy;

  return (
    <Dialog open={open} onOpenChange={next => {
      if (!next) clone.hide();
      onOpenChange(next);
    }}>
      <DialogContent
        className="max-w-[520px]"
        onPointerEnter={() => { computer.warm(); availability.warm(); }}
        onFocus={() => { computer.warm(); availability.warm(); }}
        onSubmitShortcut={() => void handleClone()}
        submitDisabled={!canSubmit}
      >
        <DialogHeader>
          <DialogTitle className="inline-flex items-center gap-2">
            <GithubIcon className="text-fg2 size-4" />
            Open GitHub project
          </DialogTitle>
          <DialogDescription className="text-fg2 text-xs">
            {cloud ? `Create a cloud workspace in ${organization?.name} from this GitHub repository.` : "Clone a remote repository onto this Mac."}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="gap-5">
          {cloudReason && (computer.required
            ? <CloudComputerV2CreateNotice required reason={computer.reason} canManage={computer.canManage} warm={computer.warm} onOpenSettings={() => onOpenChange(false)} />
            : <div className="flex flex-col gap-2">
              <p className="text-fg2 text-xs" role="status">{cloudReason}</p>
              {cloudReason === cloudCreateSeatReason(availability.cloudOrganization) &&
                <UpgradeToProButton organization={availability.cloudOrganization} />}
            </div>)}
          {cloud && me && organization && <CloudRepositoryPicker userId={me.user.id} organizationId={organization.id}
            active={open} disabled={busy} value={repositories} onManageConnections={() => onOpenChange(false)} onChange={(selected, fixtureOnly) => {
              setRepositories(selected);
              setFixtureOnly(fixtureOnly === true);
              if (selected[0]) setUrl(`https://github.com/${selected[0].owner}/${selected[0].name}`);
            }} />}
          {!cloud && <LocalGithubRepositories accountId={me?.user.id} active={open} selectedUrl={url} onPick={next => { if (!busy) setUrl(next); }} />}
          {/* URL */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="og-url" className="text-fg1 text-sm font-medium">
              Repository URL
            </label>
            <Input
              id="og-url"
              readOnly={!cloud && busy}
              autoFocus
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://github.com/owner/repo  or  git@github.com:owner/repo.git"
              spellCheck={false}
              className="text-xs read-only:bg-transparent read-only:text-fg1"
            />
            {url.trim() && !urlIsValid ? (
              <p className="text-red-text text-xs">
                That doesn't look like a git URL — use https://… or
                git@host:owner/repo.git
              </p>
            ) : !cloud ? (
              <p className="text-fg3 text-xs">HTTPS uses your Zeros GitHub sign-in.</p>
            ) : null}
          </div>

          {/* Parent folder */}
          {!cloud && <div className="flex flex-col gap-1.5">
            <label htmlFor="og-parent" className="text-fg1 text-sm font-medium">
              Parent folder
            </label>
            <div className="flex items-center gap-2">
              <Input
                id="og-parent"
                readOnly={busy}
                value={parentFolder}
                onChange={(e) => setParentFolder(e.target.value)}
                className="flex-1 text-xs read-only:bg-transparent read-only:text-fg1"
                spellCheck={false}
                placeholder="Click Browse to pick a folder…"
              />
              <Button
                variant="secondary"
                onClick={handleBrowse}
                disabled={busy}
                className="shrink-0 disabled:opacity-100"
              >
                Browse
              </Button>
            </div>
            {fullPath && (
              <p className="truncate text-fg2 text-xs" title={fullPath}>
                Will create{" "}
                <span className="bg-bg2-hover text-fg1 rounded-sm px-1 text-xs">
                  {fullPath}
                </span>
              </p>
            )}
          </div>}

          {!cloud && clone.progress && <CloneLine progress={clone.progress} />}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => !cloud && busy ? clone.cancel() : onOpenChange(false)}
            disabled={cloud && busy}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={handleClone}
            disabled={!canSubmit}
          >
            {busy && <ZerosSpinner size={16} tone="inverted" />}
            <span>{cloud ? "Create workspace" : "Clone"}</span>
            <kbd className="bg-primary-button-fg/15 text-primary-button-fg ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-sm px-1 text-xs">
              ⌘↩
            </kbd>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
