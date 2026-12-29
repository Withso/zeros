// Repository settings sections on the repo page; `RepoDetail` renders one at a
// time. Values live in this Mac's engine-owned settings database, personal to
// the repository (Environment is Keychain-backed, env-vault.ts). Each section reads the resolved tree (effective value plus
// per-leaf provenance) and the raw repo layer, so it can show inheritance and
// offer Override / Reset; external edits arrive via DB_CHANGED { kinds:
// ["settings"] }.

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import {
  Check,
  ChevronsUpDown,
  Copy,
  Eye,
  EyeOff,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  KeyRound,
  LaptopMinimal,
  Pencil,
  Plus,
  Trash2,
  Wand2,
  type LucideIcon,
} from "lucide-react";

import { Button, Input, Textarea } from "../../shared/ui";
import { CodeTextarea, Tooltip, TruncateStart } from "@/renderer/shared/ui/primitives";
import { MessageRow } from "@/renderer/shared/ui/primitives/message-row";
import { toast } from "../../shared/ui/primitives/elements";
import { cn } from "@/renderer/shared/ui/cn";
import { inspectRemoval, type RemovalPreview } from "./repository-removal-preview";
import { workspaceLabel } from "../../shell/workspace-tabs";
import { forgetAdoptedWorktree } from "../../state/adopted-worktrees";
import { isRemoteDestinationValue } from "../../state/remote-destination";
import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { getActiveTeamId, subscribeActiveTeam } from "../team/active-team";
import { removeProject, removeProjectFromEngine, loadProjects, type Project } from "../../state/projects-store";
import {
  clearRepoSettings,
  DEFAULT_BASE_BRANCH,
  DEFAULT_REMOTE_ORIGIN,
} from "./repo-settings";
import {
  useResolvedSettings,
  useSettingsChanged,
  useSettingsLayer,
  useSyncedDraft,
} from "../settings/use-settings";
import type { ResolvedSettingsWire } from "../../platform/bridge/workspace-bridge";

/** Mask the engine sends for a secret-shaped env value over the relay. */
const REDACTED = "<redacted>";
import {
  dialogPickFolder,
  gitRepoBranchCatalog,
  repositoryRemovalWorkspaces,
  repositoryRemovalChanges,
  workspaceDelete,
  workspaceList,
  type RepoBranchCatalog,
} from "../../platform/git";
import {
  forgetRepoBranchCatalog,
  hasRepoBranchCatalog,
  readRepoBranchCatalog,
  writeRepoBranchCatalog,
} from "./repo-branch-catalog-cache";

function clearRepoPerformanceSnapshots(repoRoot: string): void {
  forgetRepoBranchCatalog(repoRoot);
}
import { GithubIcon } from "../../shared/ui/github-icon";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../shared/ui/primitives/popover";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "../../shared/ui/primitives/command";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogBody,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "../../shared/ui/primitives/dialog";
import {
  selectChatToRestoreForFolder,
  useActiveChatId,
  useChats,
  useNewAgentFolder,
  useWorkspaceDispatch,
  useWorkspaceStore,
} from "../../state/store";
import {
  commitWorkspaceDeleted,
  peekArchivedWorkspaces,
  notifyProjectsChanged,
  notifyWorkspacesChanged,
  peekWorkspacesFor,
  useProjects,
} from "../../state/use-projects";
import {
  isLocalMainWorkspace,
  localMainWorkspaceId,
} from "../../state/local-main-workspace";
import {
  CHATS_BACKUP_KEY,
  CHATS_TOMBSTONE_KEY,
} from "../../state/chats-local-cache";
import { dbDeleteChat } from "../agent/agent-history-client";
import { setSetting } from "../../platform/settings";
import { clearChangesFilters } from "../../shell/workbench/tabs/changes-filter-store";
import { forgetChangesSnapshots } from "../../shell/workbench/tabs/changes-snapshot-cache";
import { forgetPrCachesForWorkspace } from "../../shell/pr/pr-cache-forget";
import { forgetViewedWorkspaces } from "../../shell/workbench/tabs/use-viewed-files";
import { forgetLastRunActions } from "../../shell/terminal/last-run-action";
import { forgetPinnedWorkspaces } from "../../state/pinned-workspaces";
import { forgetSectionWorkspaces } from "../../state/sidebar-sections";
import { forgetReviewCachesForFolders } from "../code-review/review-cache-forget";
import { forgetFileSearches } from "../../shell/file-search/file-search-memory";
import { clearTerminalFolders } from "../../shell/terminal/terminal-store";
import { clearChatPaneFolders } from "../../state/chat-panes-store";
import { clearDashboardRepoFilter } from "../dashboard/preferences";
import { forgetRepositoryVisibility, forgetWorkspaceVisibility } from "../dashboard/workspace-visibility";
import { forgetRepositoryCollapsed } from "../../shell/sidebar-collapsed-repositories";
import { folderIsOwnedByProject, folderIsWithinRoot, liveWorkspaceIdForFolder } from "../../state/workspace-resolution";
import {
  isInheritedSource,
  ResetToInherited,
  SettingsActions,
  SettingsEmptyCard,
  SettingsField,
  SettingsGroup,
  SettingsList,
  SettingsRow,
  SettingsSection,
  SourceTag,
  type SettingsSource,
} from "../settings/settings-ui";
import { RunActionsSection } from "./run-actions-section";
import { CloudBehaviorSettings } from "../settings/cloud-behavior-settings";
import { parseRemote } from "../../shell/pr/github-url";
import { parseCloudWorkspaceKey, isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { RepositoryBehaviorSettings } from "./repository-behavior-settings";
import { ACTION_PROMPTS, type ActionPromptKey } from "./action-prompt-fields";
import { FetchSubmodulesSetting } from "./fetch-submodules-setting";
import { FilesToCopySection } from "./files-to-copy-section";
import { AddEnvVariableDialog } from "./add-env-variable-dialog";
import { MCP_SECRET_SENTINEL } from "../agent-extensions/mcp-server-model";
import {
  readEnvVault,
  readEnvVaultForEdit,
  writeEnvVault,
  type EnvVaultScope,
} from "../agent/env-vault";
import { getSecret } from "../../platform/secrets";
import {
  getProviderPrefs,
  PROVIDER_KEY_ENV_VARS,
} from "../settings/provider-prefs";
import { resetEngineToDefault } from "../../platform/app";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";

export type RepoSectionId =
  | "environment"
  | "git"
  | "actions"
  | "files"
  | "paths";

export const REPO_SECTIONS: {
  id: RepoSectionId;
  label: string;
  icon: LucideIcon;
}[] = [
  { id: "environment", label: "Environment", icon: KeyRound },
  { id: "git", label: "Git", icon: GitBranch },
  { id: "actions", label: "Actions", icon: Wand2 },
  // "What does a new workspace of this repo contain?" — sits next to Paths,
  // which answers "where does it live", and before it, because this is the one
  // people hit on day one when a fresh workspace won't boot without its .env.
  { id: "files", label: "Files", icon: Copy },
  { id: "paths", label: "Paths", icon: Folder },
];

const REPO_SECTION_IDS = REPO_SECTIONS.map((s) => s.id);

export function isRepoSectionId(value: string): value is RepoSectionId {
  return (REPO_SECTION_IDS as string[]).includes(value);
}

/** Read a dot-path leaf out of the resolved effective tree + its source. */
function pick(
  resolved: ResolvedSettingsWire | null,
  path: string,
): { value: unknown; source: SettingsSource | undefined } {
  const value = path
    .split(".")
    .reduce<unknown>(
      (o, k) =>
        o && typeof o === "object"
          ? (o as Record<string, unknown>)[k]
          : undefined,
      resolved?.effective,
    );
  return {
    value,
    source: resolved?.sources[path] as SettingsSource | undefined,
  };
}

function asString(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Clear a repo override (write `null` to delete the key → fall back to the
 *  inherited value) and blank the draft. */
async function resetKey(
  layer: { write: (patch: Record<string, unknown>) => Promise<void> },
  patch: Record<string, unknown>,
  clearDraft: (v: string) => void,
): Promise<void> {
  try {
    await layer.write(patch);
    clearDraft("");
    toast.success("Reset to inherited");
  } catch {
    toast.error("Couldn't reset");
  }
}

/** Repository forms all edit this Mac's personal settings for the repository. */
export type EditableRepoLayer = "repo-local";

/** The body of one repo settings section against `layer` (this Mac's personal
 *  repository settings); the settings-page shell owns the nav. Paths manages its own scope and ignores `layer`. */
export function RepoDetail({
  project,
  section,
  layer,
  root,
  surfaceActive = true,
}: {
  project: Project;
  section: RepoSectionId;
  layer: EditableRepoLayer;
  root: string;
  /** False while RepoPage keeps this completed form in its bounded deck. */
  surfaceActive?: boolean;
}) {
  const cloud = parseCloudWorkspaceKey(root);
  if (cloud && (section === "git" || section === "actions")) {
    const remote = parseRemote(project.originUrl);
    if (!remote || remote.host !== "github.com") return null;
    const settings = (part: "git" | "actions" | "prompts") => <CloudBehaviorSettings repository={`${remote.owner}/${remote.repo}`}
      expectedOrganization={cloud.organizationId} active={surfaceActive} part={part} />;
    return section === "git" ? settings("git") : <div className="flex flex-col gap-8">{settings("prompts")}{settings("actions")}</div>;
  }
  switch (section) {
    case "paths":
      return <PathsSection project={project} />;
    case "files":
      // Saves only this project's personal settings. Gated on
      // surfaceActive so a retained hidden copy never scans the repo.
      return (
        <FilesToCopySection
          project={project}
          layer={layer}
          root={root}
          surfaceActive={surfaceActive}
        />
      );
    case "environment":
      // Secrets and workspace commands share one Environment view, but the three
      // modules stay independent so each keeps its own save behavior.
      return (
        <div className="flex flex-col gap-8">
          <EnvironmentSection project={project} layer={layer} root={root} />
          {project.isGitRepository !== false && (
            <ScriptsSection project={project} layer="repo-local" root={root} />
          )}
          <RunActionsSection project={project} layer="repo-local" root={root}>
            <SettingsGroup>
              <RepositoryBehaviorSettings part="actions" root={root} active={surfaceActive} />
            </SettingsGroup>
          </RunActionsSection>
        </div>
      );
    case "git":
      return (
        <GitSection
          project={project}
          layer={layer}
          root={root}
          surfaceActive={surfaceActive}
        />
      );
    case "actions":
      return <ActionsSection project={project} layer={layer} root={root} surfaceActive={surfaceActive} />;
    default:
      return null;
  }
}

/** The unified project page's This Mac parts, composed from the repository
 * sections with the same layer and root the repository page uses. */
export function ProjectLocalPart({
  project,
  part,
  surfaceActive = true,
}: {
  project: Project;
  part: "scripts" | "git" | "environment" | "run-actions" | "actions" | "files" | "paths";
  surfaceActive?: boolean;
}) {
  const root = project.repoRoot;
  switch (part) {
    case "scripts":
      return project.isGitRepository !== false ? <ScriptsSection project={project} layer="repo-local" root={root} /> : null;
    case "git":
      return <GitSection project={project} layer="repo-local" root={root} surfaceActive={surfaceActive} />;
    case "environment":
      return <EnvironmentSection project={project} layer="repo-local" root={root} />;
    case "run-actions":
      return (
        <RunActionsSection project={project} layer="repo-local" root={root}>
          <SettingsGroup>
            <RepositoryBehaviorSettings part="actions" root={root} active={surfaceActive} />
          </SettingsGroup>
        </RunActionsSection>
      );
    case "actions":
      return <ActionsSection project={project} layer="repo-local" root={root} surfaceActive={surfaceActive} />;
    case "files":
      return <FilesToCopySection project={project} layer="repo-local" root={root} surfaceActive={surfaceActive} />;
    case "paths":
      return <PathsSection project={project} />;
  }
}

/** A script field that edits the repo layer while surfacing inheritance. The
 *  editor holds only what THIS repo sets; empty + save means inherit. */
function OverrideField({
  id,
  label,
  description,
  source,
  draft,
  onChange,
  onReset,
  layer,
}: {
  id: string;
  label: string;
  description: string;
  source: SettingsSource | undefined;
  draft: string;
  onChange: (v: string) => void;
  /** Clear this layer's override and fall back to the inherited value. Shown
   *  only when the value is currently set in the edited layer (overridden). */
  onReset?: () => void;
  /** The layer being edited — inheritance is relative to it: a value is
   *  "inherited" when it comes from ANY other layer, "overridden" when it's set
   *  at this one. */
  layer: EditableRepoLayer;
}) {
  const inherited =
    source !== undefined && source !== layer && draft.trim() === "";
  const overridden = source === layer && draft.trim() !== "";
  return (
    <SettingsField
      htmlFor={id}
      label={
        <span className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            {label}
            {inherited && <SourceTag source={source} />}
          </span>
          {overridden && onReset && <ResetToInherited onReset={onReset} />}
        </span>
      }
    >
      <CodeTextarea
        id={id}
        value={draft}
        onChange={onChange}
        description={description}
        aria-label={`${label} script`}
      />
    </SettingsField>
  );
}

/** The renderer's typed view of a repo-scoped layer document: scripts plus the
 *  git/prompts tables the Git and Actions tabs edit. */
interface RepoSharedDoc {
  git?: { remote?: string; base_branch?: string };
  scripts?: { setup?: string; run?: string; archive?: string };
  prompts?: Partial<Record<ActionPromptKey, string>>;
}

/** The card every variable list renders in: lifted `bg1-raised` fill, `border1`
 *  frame, hairline dividers, no lock icons. */
function EnvVarList({ children }: { children: React.ReactNode }) {
  return (
    <div className="divide-border1 border-border1 bg-bg1-raised divide-y overflow-hidden rounded-lg border">
      {children}
    </div>
  );
}

/** A labelled variable group (inherited / managed-elsewhere rows) in the same
 *  card design as the scope's own list. Deliberately NOT the shared
 *  InheritedGroup — that one carries a lock icon, this design has none. */
function EnvVarGroup({
  label,
  children,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2 pt-2">
      <span className="text-fg2 text-xs font-medium">{label}</span>
      <EnvVarList>{children}</EnvVarList>
    </section>
  );
}

/** One variable, one row: NAME · eye (reveal / hide) · the value, masked as
 *  dots until revealed, copied to the clipboard on click · pencil · trash.
 *  Rows are never editable in place — the pencil reopens the Add dialog
 *  pre-filled. `value === undefined` marks a presence-only row (the real
 *  value isn't readable here): a static hint, no reveal, no copy. */
function EnvVarRow({
  name,
  value,
  hint,
  onEdit,
  onRemove,
  disabled,
}: {
  name: string;
  value?: string;
  /** Presence-only rows: shown in place of the masked value. */
  hint?: string;
  onEdit?: () => void;
  onRemove?: () => void;
  disabled?: boolean;
}) {
  const [revealed, setRevealed] = useState(false);
  const copy = async () => {
    if (value === undefined) return;
    try {
      await navigator.clipboard.writeText(value);
      toast.success(`Copied ${name}`);
    } catch {
      toast.error("Couldn't copy to the clipboard");
    }
  };
  return (
    <div className="flex items-center gap-2 py-1.5 pr-2 pl-3">
      <span className="text-fg1 min-w-0 flex-1 truncate font-mono text-sm">
        {name}
      </span>
      {value !== undefined ? (
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <Tooltip label={revealed ? "Hide value" : "Reveal value"}>
            <IconButton
              size="standard"
              onClick={() => setRevealed((v) => !v)}
              aria-pressed={revealed}
              label={
                revealed ? `Hide value of ${name}` : `Reveal value of ${name}`
              }
              className="text-fg2 hover:text-fg1 shrink-0"
            >
              {revealed ? (
                <EyeOff
                  className="size-3.5"
                  strokeWidth={1}
                  aria-hidden="true"
                />
              ) : (
                <Eye className="size-3.5" strokeWidth={1} aria-hidden="true" />
              )}
            </IconButton>
          </Tooltip>
          <Tooltip label="Copy">
            <button
              type="button"
              onClick={() => void copy()}
              aria-label={`Copy value of ${name}`}
              className="text-fg2 hover:text-fg1 min-w-0 flex-1 cursor-pointer truncate rounded-sm px-1.5 py-1 text-left font-mono text-sm transition-colors"
            >
              {revealed ? (
                value === "" ? (
                  <span className="text-fg3 italic">empty</span>
                ) : (
                  value
                )
              ) : (
                <span className="tracking-[0.25em]">••••••••</span>
              )}
            </button>
          </Tooltip>
        </div>
      ) : (
        <span className="text-fg3 min-w-0 flex-1 truncate text-xs">
          {hint ?? "••••••••"}
        </span>
      )}
      {(onEdit || onRemove) && (
        <div className="flex shrink-0 items-center gap-0.5">
          {onEdit && (
            <IconButton
              size="standard"
              onClick={onEdit}
              disabled={disabled}
              label={`Edit ${name}`}
              className="text-fg2 hover:text-fg1"
            >
              <Pencil
                className="size-3.5"
                strokeWidth={1}
                aria-hidden="true"
              />
            </IconButton>
          )}
          {onRemove && (
            <IconButton
              size="standard"
              onClick={onRemove}
              disabled={disabled}
              label={`Remove ${name}`}
              className="text-fg2 hover:bg-red-text/10 hover:text-red-text"
            >
              <Trash2
                className="size-3.5"
                strokeWidth={1}
                aria-hidden="true"
              />
            </IconButton>
          )}
        </div>
      )}
    </div>
  );
}

/** Environment vars for one scope, Keychain-only (env-vault.ts): nothing is
 *  written to settings files and every value is encrypted at rest. Rows are
 *  masked and never edited in place; every mutation is a whole-map vault
 *  write. `layer === "user"` edits the user scope, any repo layer the repo
 *  scope keyed by `root`. File-based `[env]` resolves only from the user file
 *  and team/managed policy and shows read-only, as do user-scope vars on a repo
 *  page: they reach every repo, so there is no Override. */
export function EnvironmentSection({
  project,
  layer,
  root,
  mainRepoRoot,
  ownerOrganizationId,
}: {
  project?: Project;
  layer: EditableRepoLayer | "user";
  root?: string;
  mainRepoRoot?: string;
  /** The old rail's organization view of the user-level list. */
  ownerOrganizationId?: string;
}) {
  const resolved = useResolvedSettings(root, mainRepoRoot, true, ownerOrganizationId);
  const scope = useMemo<EnvVaultScope>(
    () =>
      layer === "user"
        ? { kind: "user" }
        : { kind: "repo", repoRoot: root ?? "" },
    [layer, root],
  );
  // Secrets stay only in this mounted form instance. RepoPage's bounded view
  // deck preserves common round trips without introducing a second module-
  // lifetime copy of decrypted Keychain values.
  const [vault, setVault] = useState<Record<string, string>>({});
  /** Repo scope: the user scope's vars — read-only "Inherited from User
   *  config" rows, and reserved as repo names (there is no override concept). */
  const [userScopeVars, setUserScopeVars] = useState<Record<string, string>>(
    {},
  );
  const [vaultLoading, setVaultLoading] = useState(true);
  /** The initial read FAILED (Keychain/IPC error — not "empty"). Editing
   *  stays disabled: every save writes the whole scope map, so editing on
   *  top of a failed read would wipe the stored variables. */
  const [vaultUnreadable, setVaultUnreadable] = useState(false);
  /** Retry re-runs the same guarded read; nothing else changes the scope. */
  const [readAttempt, setReadAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // Re-arm loading on a scope CHANGE, not just on mount: a dialog save
    // riding the previous scope's `vault` into the new scope would copy one
    // repo's secrets into another. The identity guard remains required even
    // though common repo targets now stay mounted in a bounded deck.
    setVault({});
    setUserScopeVars({});
    setVaultLoading(true);
    setVaultUnreadable(false);
    void (async () => {
      let vars: Record<string, string>;
      try {
        vars = await readEnvVaultForEdit(scope);
      } catch {
        if (!cancelled) {
          setVaultUnreadable(true);
          setVaultLoading(false);
        }
        return;
      }
      const inherited =
        scope.kind === "repo" ? await readEnvVault({ kind: "user" }) : {};
      if (cancelled) return;
      setVault(vars);
      setUserScopeVars(inherited);
      setVaultUnreadable(false);
      setVaultLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [scope, readAttempt]);

  // Provider API keys that agents receive at spawn, shown read-only and
  // presence-only so this panel truthfully shows agent env. A row shows iff a key
  // is stored and the provider uses API-key auth (deriveProviderEnv's condition).
  // User layer only.
  const [providerKeyVars, setProviderKeyVars] = useState<
    Array<{ envVar: string; vendor: string }>
  >([]);
  useEffect(() => {
    if (layer !== "user") return;
    let cancelled = false;
    (async () => {
      const found: Array<{ envVar: string; vendor: string }> = [];
      for (const p of PROVIDER_KEY_ENV_VARS) {
        if (getProviderPrefs(p.agentId).authMethod !== "apiKey") continue;
        try {
          const v = await getSecret(p.secretAccount);
          if (v?.trim()) found.push({ envVar: p.envVar, vendor: p.vendor });
        } catch {
          /* keychain miss — skip */
        }
      }
      if (!cancelled) setProviderKeyVars(found);
    })();
    return () => {
      cancelled = true;
    };
  }, [layer]);

  // File-based env agents still receive (the user's `[env]`, team policy),
  // read-only so the panel stays truthful. Secret markers and engine-masked values
  // stay presence-only. User-file entries group under "Inherited from User
  // config".
  const effectiveEnv = (resolved.resolved?.effective.env ?? {}) as Record<
    string,
    unknown
  >;
  const envSources = resolved.resolved?.sources ?? {};
  // Set membership, not `in` — a var named `toString` must not be swallowed
  // by the prototype chain.
  const scopeNames = new Set(Object.keys(vault));
  const userNames = new Set(Object.keys(userScopeVars));
  const fileEntries = Object.entries(effectiveEnv)
    .filter(([key]) => !scopeNames.has(key) && !userNames.has(key))
    .map(([key, value]) => ({
      key,
      value:
        value === MCP_SECRET_SENTINEL || value === REDACTED
          ? undefined
          : String(value),
      fromUser: envSources[`env.${key}`] === "user",
    }));
  const userFileEntries = fileEntries.filter((e) => e.fromUser);
  const otherFileEntries = fileEntries.filter((e) => !e.fromUser);

  // "Add secrets" dialog — also the EDIT dialog (the pencil reopens it
  // pre-filled; rows are never edited in place). Every save is a whole-map
  // vault write merged over the last-loaded map.
  const [addOpen, setAddOpen] = useState(false);
  /** NAME the pencil is editing, or null. Non-null opens the dialog. */
  const [editing, setEditing] = useState<string | null>(null);
  /** Serializes the row-level writes (Remove) — whole-map writes racing each
   *  other would resurrect deleted variables. The modal dialog serializes its
   *  own saves. */
  const [mutating, setMutating] = useState(false);

  // Referentially stable while the dialog is open — its seed effect keys on it.
  const editingInitial = useMemo(
    () =>
      editing !== null ? { name: editing, value: vault[editing] ?? "" } : null,
    [editing, vault],
  );

  const dialogOpen = addOpen || editing !== null;
  const handleDialogOpenChange = (next: boolean) => {
    if (!next) {
      setAddOpen(false);
      setEditing(null);
    }
  };

  const handleDialogSave = async (
    newVars: Record<string, string>,
    { renamedFrom }: { renamedFrom?: string },
  ): Promise<boolean> => {
    const next = { ...vault, ...newVars };
    // An edit saved under a new NAME moved the variable — drop the old key.
    // (hasOwn, not `in`: a var named `toString` must still get deleted.)
    if (
      renamedFrom &&
      !Object.prototype.hasOwnProperty.call(newVars, renamedFrom)
    )
      delete next[renamedFrom];
    try {
      await writeEnvVault(scope, next);
    } catch {
      toast.error("Couldn't save to the Keychain");
      return false;
    }
    setVault(next);
    const n = Object.keys(newVars).length;
    toast.success(
      n === 1 ? "Saved to the Keychain" : `Added ${n} secrets to the Keychain`,
    );
    return true;
  };

  const handleRemove = async (name: string) => {
    if (mutating) return;
    setMutating(true);
    try {
      const next = { ...vault };
      delete next[name];
      try {
        await writeEnvVault(scope, next);
      } catch {
        toast.error("Couldn't save to the Keychain");
        return;
      }
      setVault(next);
      toast.success(`Removed ${name}`);
    } finally {
      setMutating(false);
    }
  };

  const names = Object.keys(vault);
  // Until the initial vault read lands (or if it failed), `vault` is {} — a
  // dialog Save in that window would overwrite the whole stored scope with
  // just the new entries. A concurrent Remove has the same stale-map risk.
  const addDisabled = vaultLoading || vaultUnreadable || mutating;
  /** Repo scope: user-level vars NOT shadowed by a repo var of the same name.
   *  A shadowed one is hidden (repo wins at spawn, so it never reaches this
   *  repo's agents) and is NOT reserved — the dialog edits the repo entry. */
  const inheritedUserNames = Object.keys(userScopeVars).filter(
    (n) => !scopeNames.has(n),
  );

  return (
    <SettingsSection
      title={layer === "user" ? undefined : "Secrets"}
      description={
        layer === "user"
          ? "Passed to every agent on this Mac. Stored in your Keychain."
          : project?.isGitRepository === false
            ? "These secrets are passed to agents working in this folder"
            : "These secrets are passed to agents in this repo, for all workspaces"
      }
      action={
        names.length > 0 ? (
          <Button
            variant="primary"
            onClick={() => setAddOpen(true)}
            disabled={addDisabled}
          >
            <Plus className="size-3.5" strokeWidth={1} aria-hidden="true" />
            Add secrets
          </Button>
        ) : undefined
      }
    >
      <AddEnvVariableDialog
        open={dialogOpen}
        onOpenChange={handleDialogOpenChange}
        isUserScope={scope.kind === "user"}
        existingNames={names}
        reservedNames={inheritedUserNames}
        initial={editingInitial}
        onSave={handleDialogSave}
      />
      {vaultUnreadable ? (
        <MessageRow
          tone="error"
          role="alert"
          className="min-h-11"
          actions={
            <Button
              variant="ghost"
              size="compact"
              onClick={() => setReadAttempt((attempt) => attempt + 1)}
            >
              Retry
            </Button>
          }
        >
          Couldn’t read the Keychain.
        </MessageRow>
      ) : names.length === 0 ? (
        !vaultLoading && (
          <SettingsEmptyCard
            title="No secrets yet"
            action={
              <Button
                variant="primary"
                onClick={() => setAddOpen(true)}
                disabled={addDisabled}
              >
                <Plus className="size-3.5" strokeWidth={1} aria-hidden="true" />
                Add
              </Button>
            }
          />
        )
      ) : (
        <EnvVarList>
          {names.map((name) => (
            <EnvVarRow
              key={name}
              name={name}
              value={vault[name]}
              onEdit={() => setEditing(name)}
              onRemove={() => void handleRemove(name)}
              disabled={mutating}
            />
          ))}
        </EnvVarList>
      )}

      {/* User-level vars on a repo page: they already reach every repo's
          agents, so they're read-only here — no Override, no pencil/trash.
          The user's own vault vars plus any `[env]` the user settings file
          sets, in the same row design. */}
      {(scope.kind === "repo" && inheritedUserNames.length > 0) ||
      userFileEntries.length > 0 ? (
        <EnvVarGroup label="Inherited from User config">
          {scope.kind === "repo" &&
            inheritedUserNames.map((name) => (
              <EnvVarRow key={name} name={name} value={userScopeVars[name]} />
            ))}
          {userFileEntries.map((e) => (
            <EnvVarRow key={e.key} name={e.key} value={e.value} hint="••••" />
          ))}
        </EnvVarGroup>
      ) : null}

      {otherFileEntries.length > 0 && (
        <EnvVarGroup label="From settings files (read-only)">
          {otherFileEntries.map((e) => (
            <EnvVarRow key={e.key} name={e.key} value={e.value} hint="••••" />
          ))}
        </EnvVarGroup>
      )}

      {/* Provider API keys — injected into every agent's env at spawn, so
          they belong in this picture, but they're MANAGED in Settings →
          Agents and stored encrypted: read-only, presence-only rows. */}
      {layer === "user" && providerKeyVars.length > 0 && (
        <EnvVarGroup label="Provider API keys — managed in Settings → Agents">
          {providerKeyVars.map((p) => (
            <EnvVarRow
              key={p.envVar}
              name={p.envVar}
              hint={`•••• ${p.vendor} key, stored encrypted`}
            />
          ))}
        </EnvVarGroup>
      )}
    </SettingsSection>
  );
}

/** The User-scope Environment section (Settings → Environment) — the same editor
 *  as the per-repo layers, bound to this Mac's user layer
 *  that every project inherits. A no-props Panel for the Settings page. */
export function UserEnvironmentPanel({ ownerOrganizationId }: { ownerOrganizationId?: string } = {}) {
  return <EnvironmentSection layer="user" ownerOrganizationId={ownerOrganizationId} />;
}

// Two pickers over the layered `git.base_branch` and `git.remote` keys. The base
// is a plain name (createWorkspace forks from `<remote>/<name>`; unset
// auto-detects the remote's HEAD). The remote applies live to existing
// workspaces (settings/repo-git.ts). Selections save immediately; values from
// weaker layers carry a SourceTag and this layer's own get Reset.

/** The repo's remotes + forkable branches, freshened in two passes: an
 *  instant local-refs read paints first, then a network pass (bounded
 *  best-effort `git fetch`) replaces it so the list reflects the live remote.
 *  `refresh()` re-runs both passes (after a save). */
function useRepoBranchCatalog(
  repoRoot: string,
  surfaceActive: boolean,
): {
  catalog: RepoBranchCatalog | null;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  // Local refs are usable immediately on a return visit; network freshness
  // still replaces them later without clearing either picker.
  const [catalogSnapshot, setCatalogSnapshot] = useState<{
    repoRoot: string;
    catalog: RepoBranchCatalog | null;
  }>(() => ({
    repoRoot,
    catalog: readRepoBranchCatalog(repoRoot),
  }));
  const catalog =
    catalogSnapshot.repoRoot === repoRoot
      ? catalogSnapshot.catalog
      : readRepoBranchCatalog(repoRoot);
  const [loadingSnapshot, setLoadingSnapshot] = useState({
    repoRoot,
    loading: !hasRepoBranchCatalog(repoRoot),
  });
  const loading =
    loadingSnapshot.repoRoot === repoRoot
      ? loadingSnapshot.loading
      : !hasRepoBranchCatalog(repoRoot);
  // Monotonic guard: a stale pass (unmount, repoRoot switch, older refresh)
  // must never clobber a newer one's result.
  const epoch = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++epoch.current;
    setLoadingSnapshot({
      repoRoot,
      loading: !hasRepoBranchCatalog(repoRoot),
    });
    try {
      const instant = await gitRepoBranchCatalog({ repoRoot });
      if (epoch.current === mine && instant) {
        writeRepoBranchCatalog(repoRoot, instant);
        setCatalogSnapshot({ repoRoot, catalog: instant });
      }
    } catch {
      /* not a repo / engine unavailable — pickers render their empty state */
    } finally {
      if (epoch.current === mine) {
        setLoadingSnapshot({ repoRoot, loading: false });
      }
    }
    // Freshen in the background: refresh() awaits only the instant pass, so a
    // save's `await refresh()` never waits on a slow remote (the fetch is bounded
    // at ~13s). The epoch guard discards a superseded pass.
    void (async () => {
      try {
        const fresh = await gitRepoBranchCatalog({ repoRoot, fetch: true });
        if (epoch.current === mine && fresh) {
          writeRepoBranchCatalog(repoRoot, fresh);
          setCatalogSnapshot({ repoRoot, catalog: fresh });
        }
      } catch {
        /* offline — the instant (local-refs) pass stands */
      }
    })();
  }, [repoRoot]);

  useEffect(() => {
    if (!surfaceActive) return;
    // A repoRoot change or retained-view park invalidates the prior pass. The
    // transport may finish, but a hidden form does not publish new local UI.
    void refresh();
    return () => {
      epoch.current += 1;
    };
  }, [refresh, surfaceActive]);

  // Stay live: a `git.remote`/`git.base_branch` change from another device,
  // an agent, or a hand-edited TOML must re-list (the section prefers the
  // catalog's effective values, which would otherwise go stale).
  const refreshWhileActive = useCallback(() => {
    if (surfaceActive) void refresh();
  }, [refresh, surfaceActive]);
  useSettingsChanged(refreshWhileActive);

  return { catalog, loading, refresh };
}

// `min-w-0` + truncate so a long branch name shrinks instead of overflowing the
// column.
const GIT_PICKER_TRIGGER_CLS =
  "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md border border-border2 bg-transparent pl-2.5 pr-2 text-xs text-fg1 transition-colors duration-fast ease-out hover:border-border3 hover:bg-bg2-hover disabled:opacity-50";

/** The source glyph shown inside the branch trigger: where new workspaces
 *  come from — GitHub, another git host, or this machine's local branches. */
function BranchSourceIcon({ catalog }: { catalog: RepoBranchCatalog | null }) {
  if (!catalog) {
    return (
      <GitBranch className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
    );
  }
  if (catalog?.branchSource === "remote") {
    const listed = catalog.remotes.find((r) => r.name === catalog.listedRemote);
    return listed?.isGitHub ? (
      <GithubIcon className="text-fg2 size-3.5 shrink-0" strokeWidth={1.75} />
    ) : (
      <Globe className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
    );
  }
  return (
    <LaptopMinimal className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
  );
}

function GitSection({
  project,
  layer,
  root,
  mainRepoRoot,
  surfaceActive = true,
}: {
  project: Project;
  layer: EditableRepoLayer;
  root: string;
  mainRepoRoot?: string;
  surfaceActive?: boolean;
}) {
  const resolved = useResolvedSettings(root, mainRepoRoot);
  const repo = useSettingsLayer(layer, root);
  // Catalog always reads the MAIN checkout (a registered repo root — the
  // engine clamps the op to known roots). Settings reached through a worktree
  // use that same personal repository owner, and refs are repo-wide too.
  const {
    catalog,
    loading: catalogLoading,
    refresh,
  } = useRepoBranchCatalog(project.repoRoot, surfaceActive);
  const [saving, setSaving] = useState(false);
  const [branchOpen, setBranchOpen] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);

  const remotePick = pick(resolved.resolved, "git.remote");
  const basePick = pick(resolved.resolved, "git.base_branch");
  const resolvedReady = resolved.resolved !== null;

  // Effective values — the catalog's view wins (it folds in HEAD
  // auto-detection); the resolved tree covers the pre-catalog frame.
  const effectiveRemote =
    catalog?.effectiveRemote ??
    (asString(remotePick.value) || DEFAULT_REMOTE_ORIGIN);
  const effectiveBase =
    catalog?.effectiveBase ?? (asString(basePick.value) || DEFAULT_BASE_BRANCH);

  const saveGit = async (
    patch: { remote?: string | null; base_branch?: string | null },
    successMsg: string,
  ) => {
    setSaving(true);
    try {
      await repo.write({ git: patch });
      toast.success(successMsg);
      // Re-list against the just-saved values (write awaits the engine, so
      // the next resolve sees them).
      await refresh();
    } catch {
      toast.error("Couldn't save Git settings");
    } finally {
      setSaving(false);
    }
  };

  // Inheritance chrome, same semantics as OverrideField: a value set by THIS
  // layer gets Reset; one supplied by any other layer gets its provenance tag
  // ("Default" = auto-detected / built-in).
  const branchOverridden = basePick.source === layer;
  const remoteOverridden = remotePick.source === layer;

  // Passive reads never disable an already-rendered control. A selection can
  // write its exact patch without waiting for the raw layer document; only the
  // user's own save operation is mutually exclusive.
  const busy = saving;

  // The saved base may no longer exist on the remote (deleted branch). Keep it
  // pickable at the top, flagged, so the trigger value is always in the list and
  // the user can see why creation would fall back.
  const branchRows: { name: string; missing?: boolean }[] = catalog
    ? catalog.branches.some((b) => b.name === effectiveBase) ||
      catalog.branches.length === 0
      ? catalog.branches
      : [{ name: effectiveBase, missing: true }, ...catalog.branches]
    : resolvedReady
      ? [{ name: effectiveBase }]
      : [];
  const baseMissing =
    catalog !== null &&
    catalog.branchSource === "remote" &&
    catalog.branches.length > 0 &&
    !catalog.branches.some((b) => b.name === effectiveBase);

  const branchLabel = catalog
    ? catalog.branchSource === "remote"
      ? `${catalog.listedRemote}/${effectiveBase}`
      : effectiveBase
    : resolvedReady
      ? `${effectiveRemote}/${effectiveBase}`
      : "Choose branch";

  // Resolved settings are already an exact-key value, so they are a useful
  // first row while the richer Git catalog revalidates. An authoritative empty
  // catalog replaces this fallback with the real "No remotes" state.
  const remoteRows =
    catalog?.remotes ??
    (resolvedReady
      ? [{ name: effectiveRemote, url: "", isGitHub: false }]
      : []);

  // The configured remote isn't in `git remote` output (renamed/removed) —
  // say so instead of silently listing local branches.
  const remoteGone =
    catalog !== null && !catalog.remoteExists && catalog.remotes.length > 0;
  // The remote IS configured but its remote-tracking namespace is empty
  // (freshly added, or offline before the first fetch) — the engine fell back
  // to local branches; creation does the same in this state.
  const remoteEmpty =
    catalog !== null &&
    catalog.remoteExists &&
    catalog.branchSource === "local";

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection
        title={
          <span className="flex items-center gap-2">
            Branch new workspaces from
            {!branchOverridden && resolvedReady && (
              <SourceTag source={basePick.source} />
            )}
          </span>
        }
        description="Each workspace is an isolated copy of your codebase."
      >
        <div className="flex items-center gap-3">
          <Popover open={branchOpen} onOpenChange={setBranchOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={GIT_PICKER_TRIGGER_CLS}
                disabled={busy}
                aria-label="Branch new workspaces from"
                aria-busy={catalogLoading || undefined}
              >
                <BranchSourceIcon catalog={catalog} />
                <span className="min-w-0 truncate font-medium tabular-nums">
                  {branchLabel}
                </span>
                <ChevronsUpDown
                  className="text-fg2 size-3.5 shrink-0"
                  aria-hidden="true"
                />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              sideOffset={4}
              className="w-[300px] p-0"
            >
              <Command defaultValue={effectiveBase}>
                <CommandInput placeholder="Search branches…" />
                <CommandList className="max-h-[260px]">
                  {branchRows.length === 0 && !catalogLoading && (
                    <CommandEmpty>No branches found.</CommandEmpty>
                  )}
                  {branchRows.map((b) => (
                    <CommandItem
                      key={b.name}
                      value={b.name}
                      disabled={busy}
                      onSelect={() => {
                        setBranchOpen(false);
                        if (b.name === effectiveBase && branchOverridden)
                          return;
                        void saveGit(
                          { base_branch: b.name },
                          `New workspaces branch from ${
                            catalog?.listedRemote
                              ? `${catalog.listedRemote}/${b.name}`
                              : b.name
                          }`,
                        );
                      }}
                    >
                      {b.name === effectiveBase ? (
                        <Check className="text-fg1 size-3.5 shrink-0" />
                      ) : (
                        <span className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate">{b.name}</span>
                      {b.missing ? (
                        <span className="text-fg3 ml-auto shrink-0 text-xs">
                          {catalog?.listedRemote
                            ? `not on ${catalog.listedRemote}`
                            : "not found"}
                        </span>
                      ) : (
                        b.name === catalog?.detectedDefault && (
                          <span className="text-fg3 ml-auto shrink-0 text-xs">
                            default
                          </span>
                        )
                      )}
                    </CommandItem>
                  ))}
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          {branchOverridden && (
            <ResetToInherited
              onReset={() => {
                if (busy) return; // single-flight: a save is already running
                void saveGit(
                  { base_branch: null },
                  "Branch reset — auto-detects the remote's default",
                );
              }}
            />
          )}
        </div>
        {baseMissing && (
          <p className="text-yellow-text text-xs">
            “{effectiveBase}” wasn’t found on {catalog?.listedRemote} — new
            workspaces will fall back to a local branch until it exists there.
          </p>
        )}
        {remoteGone && (
          <p className="text-yellow-text text-xs">
            Remote “{effectiveRemote}” isn’t configured in this repository —
            showing local branches instead.
          </p>
        )}
        {remoteEmpty && (
          <p className="text-yellow-text text-xs">
            No branches from “{effectiveRemote}” yet (not fetched, or offline) —
            showing local branches. New workspaces fall back the same way.
          </p>
        )}
      </SettingsSection>

      <SettingsSection
        title={
          <span className="flex items-center gap-2">
            Remote origin
            {!remoteOverridden && resolvedReady && (
              <SourceTag source={remotePick.source} />
            )}
          </span>
        }
        description="Where should we push, pull, and create PRs?"
      >
        <div className="flex items-center gap-3">
          <Popover open={remoteOpen} onOpenChange={setRemoteOpen}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={GIT_PICKER_TRIGGER_CLS}
                disabled={busy}
                aria-label="Remote for push, pull, and PRs"
                aria-busy={catalogLoading || undefined}
              >
                <span className="min-w-0 truncate font-medium tabular-nums">
                  {catalog && catalog.remotes.length === 0
                    ? "No remotes"
                    : catalog || resolvedReady
                      ? effectiveRemote
                      : "Choose remote"}
                </span>
                <ChevronsUpDown
                  className="text-fg2 size-3.5 shrink-0"
                  aria-hidden="true"
                />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="start"
              sideOffset={4}
              className="w-[340px] p-0"
            >
              <Command defaultValue={effectiveRemote}>
                <CommandList className="max-h-[260px]">
                  {remoteRows.length === 0 && !catalogLoading && (
                    <CommandEmpty>No remotes configured.</CommandEmpty>
                  )}
                  {remoteRows.map((r) => (
                    <CommandItem
                      key={r.name}
                      value={r.name}
                      disabled={busy}
                      onSelect={() => {
                        setRemoteOpen(false);
                        if (r.name === effectiveRemote && remoteOverridden)
                          return;
                        void saveGit(
                          { remote: r.name },
                          `Push, pull, and PRs use ${r.name}`,
                        );
                      }}
                    >
                      {r.name === effectiveRemote ? (
                        <Check className="text-fg1 size-3.5 shrink-0" />
                      ) : (
                        <span className="size-3.5 shrink-0" />
                      )}
                      {r.isGitHub ? (
                        <GithubIcon
                          className="text-fg2 size-3.5 shrink-0"
                          strokeWidth={1.75}
                        />
                      ) : (
                        <Globe
                          className="text-fg2 size-3.5 shrink-0"
                          aria-hidden="true"
                        />
                      )}
                      <span className="shrink-0">{r.name}</span>
                      <span className="text-fg3 ml-auto min-w-0 truncate text-xs">
                        {r.url}
                      </span>
                    </CommandItem>
                  ))}
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          {remoteOverridden && (
            <ResetToInherited
              onReset={() => {
                if (busy) return; // single-flight: a save is already running
                void saveGit({ remote: null }, "Remote reset to inherited");
              }}
            />
          )}
        </div>
        {catalog && catalog.remotes.length === 0 && (
          <p className="text-fg2 text-xs">
            This repository has no git remotes. New workspaces branch from local
            branches; add a remote (e.g.{" "}
            <code className="bg-bg2-hover rounded-sm px-1 py-0.5 font-code">
              git remote add origin &lt;url&gt;
            </code>
            ) to push and open pull requests.
          </p>
        )}
      </SettingsSection>

      {/* This Mac only; saved to the repository's personal settings. */}
      <SettingsList>
        {!isCloudWorkspace(root) && <FetchSubmodulesSetting root={root} mainRepoRoot={mainRepoRoot} />}
        <RepositoryBehaviorSettings part="git" root={root} active={surfaceActive} />
      </SettingsList>
    </div>
  );
}

const SCRIPT_AUTOSAVE_DELAY_MS = 500;

function ScriptsSection({
  project,
  layer,
  root,
  mainRepoRoot,
}: {
  project: Project;
  layer: EditableRepoLayer;
  root: string;
  mainRepoRoot?: string;
}) {
  const resolved = useResolvedSettings(root, mainRepoRoot);
  const {
    layer: scriptLayer,
    loading: scriptsLoading,
    write: writeScripts,
  } = useSettingsLayer(layer, root);
  const saved = ((scriptLayer?.doc ?? {}) as RepoSharedDoc).scripts ?? {};

  const [setupDraft, setSetupDraft] = useSyncedDraft(saved.setup ?? "");
  const [archiveDraft, setArchiveDraft] = useSyncedDraft(saved.archive ?? "");

  const latestDraftsRef = useRef({ setup: setupDraft, archive: archiveDraft });
  latestDraftsRef.current = { setup: setupDraft, archive: archiveDraft };
  const autosaveRunningRef = useRef(false);
  const autosaveQueuedRef = useRef(false);

  // Run commands live in the "Run actions" module below, which clears the legacy
  // `scripts.run`, so Setup / Archive autosave as a pair that never touches
  // `run`. Writes are serialized: typing during a bridge write queues the latest
  // complete pair instead of racing an older one.
  const autosaveLatest = useCallback(async () => {
    if (autosaveRunningRef.current) {
      autosaveQueuedRef.current = true;
      return;
    }

    autosaveRunningRef.current = true;
    try {
      do {
        autosaveQueuedRef.current = false;
        const snapshot = { ...latestDraftsRef.current };
        try {
          await writeScripts({
            scripts: {
              setup: snapshot.setup || null,
              archive: snapshot.archive || null,
            },
          });
        } catch {
          toast.error("Couldn't autosave scripts");
          break;
        }

        const latest = latestDraftsRef.current;
        if (
          latest.setup !== snapshot.setup ||
          latest.archive !== snapshot.archive
        ) {
          autosaveQueuedRef.current = true;
        }
      } while (autosaveQueuedRef.current);
    } finally {
      autosaveRunningRef.current = false;
    }
  }, [writeScripts]);

  useEffect(() => {
    const dirty =
      setupDraft !== (saved.setup ?? "") ||
      archiveDraft !== (saved.archive ?? "");
    if (scriptsLoading || !dirty) return;

    const timeout = window.setTimeout(
      () => void autosaveLatest(),
      SCRIPT_AUTOSAVE_DELAY_MS,
    );
    return () => window.clearTimeout(timeout);
  }, [
    archiveDraft,
    autosaveLatest,
    saved.archive,
    saved.setup,
    scriptsLoading,
    setupDraft,
  ]);

  const setup = pick(resolved.resolved, "scripts.setup");
  const archive = pick(resolved.resolved, "scripts.archive");

  return (
    <SettingsSection description="On Windows these run in Git's shell.">
      <div className="flex flex-col gap-3">
        <OverrideField
          id={`script-setup-${project.id}`}
          label="Setup"
          description="Runs on every worktree creation"
          source={setup.source}
          draft={setupDraft}
          onChange={setSetupDraft}
          onReset={() => setSetupDraft("")}
          layer={layer}
        />
        <OverrideField
          id={`script-archive-${project.id}`}
          label="Archive"
          description="Runs before a workspace is archived"
          source={archive.source}
          draft={archiveDraft}
          onChange={setArchiveDraft}
          onReset={() => setArchiveDraft("")}
          layer={layer}
        />
      </div>
    </SettingsSection>
  );
}

function ActionsSection({
  project,
  layer,
  root,
  mainRepoRoot,
  surfaceActive,
}: {
  project: Project;
  layer: EditableRepoLayer;
  root: string;
  mainRepoRoot?: string;
  surfaceActive: boolean;
}) {
  const resolved = useResolvedSettings(root, mainRepoRoot, surfaceActive);
  const repo = useSettingsLayer(layer, root, surfaceActive);
  const saved = ((repo.layer?.doc ?? {}) as RepoSharedDoc).prompts ?? {};
  const drafts: Record<ActionPromptKey, [string, (value: string) => void]> = {
    general: useSyncedDraft(saved.general ?? ""),
    create_pr: useSyncedDraft(saved.create_pr ?? ""),
    code_review: useSyncedDraft(saved.code_review ?? ""),
    fix_errors: useSyncedDraft(saved.fix_errors ?? ""),
    resolve_merge_conflicts: useSyncedDraft(saved.resolve_merge_conflicts ?? ""),
  };
  const changed = ACTION_PROMPTS.filter(({ key }) => drafts[key][0].trim() !== (saved[key] ?? ""));

  const handleSave = async () => {
    try {
      await repo.write({ prompts: Object.fromEntries(changed.map(({ key }) => [key, drafts[key][0].trim() || null])) });
      toast.success("Preferences saved");
    } catch {
      toast.error("Couldn't save preferences");
    }
  };

  return (
    <SettingsSection
      title="Actions"
      description="Configure action-specific instructions for this repository."
    >
      <SettingsList>
        {ACTION_PROMPTS.map(({ key, label, hint, placeholder, rows }) => {
          const [draft, setDraft] = drafts[key];
          const effective = pick(resolved.resolved, `prompts.${key}`);
          const inherited = effective.source !== undefined && effective.source !== layer && draft.trim() === "";
          const overridden = effective.source === layer && draft.trim() !== "";
          const id = `prompts-${key}-${project.id}`;
          return (
            <SettingsField
              key={key}
              htmlFor={id}
              label={
                <span className="flex items-start justify-between gap-2">
                  <span className="flex flex-col gap-0.5">
                    <span className="flex items-center gap-2">
                      {label}
                      {inherited && <SourceTag source={effective.source} />}
                    </span>
                    <span className="text-fg2 text-xs font-normal">{hint}</span>
                  </span>
                  {overridden && (
                    <ResetToInherited
                      onReset={() => void resetKey(repo, { prompts: { [key]: null } }, setDraft)}
                    />
                  )}
                </span>
              }
            >
              <Textarea
                id={id}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={asString(effective.value) || placeholder}
                rows={rows}
                spellCheck={false}
                className="font-code"
              />
            </SettingsField>
          );
        })}
      </SettingsList>
      <SettingsActions>
        <Button
          variant="secondary"
          onClick={() => void handleSave()}
          disabled={repo.loading || changed.length === 0}
        >
          Save
        </Button>
      </SettingsActions>
    </SettingsSection>
  );
}

interface RepoLocalDoc {
  workspaces?: { path?: string };
}

function PathsSection({ project }: { project: Project }) {
  const resolved = useResolvedSettings(project.repoRoot);
  const local = useSettingsLayer("repo-local", project.repoRoot);
  const repoPath =
    ((local.layer?.doc ?? {}) as RepoLocalDoc).workspaces?.path ?? "";
  const effective = pick(resolved.resolved, "workspaces.path");

  const [draft, setDraft] = useSyncedDraft(repoPath);

  const handleSave = async () => {
    const trimmed = draft.trim();
    try {
      await local.write({ workspaces: { path: trimmed || null } });
      toast.success(
        trimmed
          ? "Workspaces path saved"
          : "Workspaces path cleared — using the default",
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Couldn't save the workspaces path");
    }
  };

  const handleBrowse = async () => {
    const picked = await dialogPickFolder({
      title: "Choose a workspaces folder",
      defaultPath: draft.trim() || asString(effective.value) || undefined,
    });
    if (picked) setDraft(picked);
  };

  const inherited = isInheritedSource(effective.source) && draft.trim() === "";

  return (
    <div className="flex flex-col gap-8">
      <SettingsSection title="Identity">
        <SettingsList>
          <SettingsRow label="Name" className="grid grid-cols-[auto_minmax(0,1fr)]">
            <span className="text-fg2 ml-auto wrap-anywhere select-text text-sm">{project.name}</span>
          </SettingsRow>
          {project.isGitRepository !== false && (
            <SettingsRow label="Slug" className="grid grid-cols-[auto_minmax(0,1fr)]">
              <span className="text-fg2 ml-auto wrap-anywhere select-text text-sm">
                {project.repoSlug || "—"}
              </span>
            </SettingsRow>
          )}
          {project.isGitRepository !== false && (
            <SettingsRow label="Origin">
              <span
                className={cn(
                  "text-sm",
                  project.originUrl ? "text-fg2" : "text-fg3 italic",
                )}
              >
                {project.originUrl ?? "Not set"}
              </span>
            </SettingsRow>
          )}
          <SettingsRow label="Root path" className="grid grid-cols-[auto_minmax(0,1fr)]">
            <Tooltip label={project.repoRoot} className="wrap-anywhere">
              <TruncateStart className="text-fg2 ml-auto select-text text-sm">
                {project.repoRoot}
              </TruncateStart>
            </Tooltip>
          </SettingsRow>
        </SettingsList>
      </SettingsSection>

      {project.isGitRepository !== false && !isCloudWorkspace(project.repoRoot) && (
        <SettingsSection
          title="Workspaces"
          description="Where new worktrees are created. Personal to this Mac and never committed to Git."
        >
          <SettingsField
            htmlFor={`workspaces-${project.id}`}
            label={
              <span className="flex items-center gap-2">
                Workspaces path
                {inherited && <SourceTag source={effective.source} />}
              </span>
            }
          >
            <div className="flex flex-row gap-2">
              <Input
                id={`workspaces-${project.id}`}
                type="text"
                spellCheck={false}
                autoComplete="off"
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder={
                  asString(effective.value) ||
                  `~/zeros/workspaces/${project.repoSlug || "<slug>"}`
                }
                className="flex-1 font-mono text-sm"
                aria-label="Workspaces path"
              />
              <Button
                variant="secondary"
                onClick={() => void handleBrowse()}
              >
                <FolderOpen className="size-3.5" aria-hidden="true" />
                Browse
              </Button>
              <Button
                variant="secondary"
                onClick={() => void handleSave()}
                disabled={!local.layer || !!local.readError || !!resolved.readError || draft.trim() === repoPath}
              >
                Save
              </Button>
            </div>
          </SettingsField>
        </SettingsSection>
      )}

      <RemoveRepositorySection project={project} />
    </div>
  );
}

// Removing a repository deletes every Zeros-created worktree, its chats and its
// per-repo UI prefs, but never the source checkout: the synthetic local-main
// row is skipped twice over, and deleteWorkspace runs `git worktree remove`
// with includeBranch:false, so source branches and refs stay intact.
function RemoveRepositorySection({ project }: { project: Project }) {
  const plainFolder = project.isGitRepository === false;
  const [confirmOpen, setConfirmOpen] = useState(false);

  return (
    <SettingsSection
      title={plainFolder ? "Remove folder" : "Remove repository"}
      description={
        plainFolder
          ? "Remove this folder and its chats from Zeros. Your files stay on disk."
          : "Take this repo out of Zeros and delete the worktrees Zeros created for it. Your source folder is left untouched."
      }
    >
      <div>
        <Button
          variant="destructive-secondary"
          onClick={() => setConfirmOpen(true)}
        >
          <Trash2 className="size-3.5" aria-hidden="true" />
          {plainFolder ? "Remove folder" : "Remove repository"}
        </Button>
      </div>

      <RemoveRepositoryDialog
        project={project}
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
      />
    </SettingsSection>
  );
}

/** The confirmation + removal flow behind every "Remove repository" entry
 *  point (this section and the sidebar's repository menu). The caller owns
 *  only `open`; the dialog refuses to close while a removal is in flight. */
export function RemoveRepositoryDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open) return null;
  return <OpenRemovalDialog key={JSON.stringify([project.id, project.repoRoot])} project={project} onOpenChange={onOpenChange} />;
}

function OpenRemovalDialog({ project, onOpenChange }: {
  project: Project;
  onOpenChange: (open: boolean) => void;
}) {
  const plainFolder = project.isGitRepository === false;
  const cloud = isCloudWorkspace(project.repoRoot);
  const { repoRoot, repoSlug } = project;
  const [owner] = useState(() => ({ team: getActiveTeamId(), bridge: getActiveBridge() }));
  const [preview, setPreview] = useState<RemovalPreview>(() => ({
    workspaces: [], counts: new Map(), checking: !plainFolder && !cloud,
  }));
  const removing = useRef(false);
  useEffect(() => subscribeActiveTeam(() => {
    if (!removing.current) onOpenChange(false);
  }), [onOpenChange]);
  const stopCheck = useRef<() => void>(() => {});
  const inspect = useCallback((publish: (value: RemovalPreview) => void) => inspectRemoval(
    { repoRoot, repoSlug },
    [...(peekWorkspacesFor(repoSlug) ?? []), ...peekArchivedWorkspaces()],
    () => repositoryRemovalWorkspaces(repoRoot, project.registeredRoot),
    id => repositoryRemovalChanges(repoRoot, id),
    publish,
  ), [repoRoot, repoSlug, project.registeredRoot]);
  useEffect(() => {
    if (plainFolder || cloud || isRemoteDestinationValue(repoRoot)) return;
    stopCheck.current = inspect(value => {
      setPreview(value);
      if (value.failed) toast.error(`Couldn't remove ${project.name}`);
    });
    return () => stopCheck.current();
  }, [cloud, plainFolder, repoRoot, project.name, inspect]);
  const recheck = () => new Promise<RemovalPreview | null>(resolve => {
    setPreview({ ...preview, checking: true });
    const cancel = inspect(value => { if (!value.checking) resolve(value); });
    stopCheck.current = () => { cancel(); resolve(null); };
  });
  const warnings = preview.workspaces.filter(row => preview.counts.has(row.id) && preview.counts.get(row.id) !== 0);
  const total = preview.workspaces.length;
  const dispatch = useWorkspaceDispatch();
  const chats = useChats();
  const activeChatId = useActiveChatId();
  const newAgentFolder = useNewAgentFolder();
  const { projects } = useProjects();
  const [busy, setBusy] = useState(false);

  const handleRemove = async () => {
    if (removing.current || preview.checking || isRemoteDestinationValue(project.repoRoot)) return;
    const current = () => getActiveTeamId() === owner.team && getActiveBridge() === owner.bridge &&
      loadProjects().some(p => p.id === project.id && p.repoRoot === project.repoRoot);
    if (!current()) return onOpenChange(false);
    removing.current = true;
    const activeChat = chats.find((c) => c.id === activeChatId) ?? null;
    const activeFolderAtStart = activeChat?.folder ?? newAgentFolder ?? null;
    try {
      const fresh = plainFolder || cloud ? preview : await recheck();
      if (!fresh) return;
      if (!current()) return onOpenChange(false);
      setPreview(fresh);
      if (fresh.failed) throw new Error("Workspace list unavailable");
      if (fresh.entryOnly) {
        await removeProjectFromEngine(project);
        removeProject(project.id, true);
        onOpenChange(false);
        notifyProjectsChanged();
        notifyWorkspacesChanged(repoSlug);
        return;
      }
      // A new workspace, a larger count or a newly unreadable checkout needs
      // confirmation with the new warning visible.
      const needsConfirmation = (next: RemovalPreview) => {
        const increased = next.workspaces.find(({ id }) => {
          const before = preview.counts.get(id), now = next.counts.get(id);
          return before === undefined || (now == null ? before !== null : now > (before ?? 0));
        });
        if (increased) setPreview({ ...next, workspaces: [increased, ...next.workspaces.filter(ws => ws !== increased)] });
        return !!increased;
      };
      if (needsConfirmation(fresh)) return;
      setBusy(true);
      const workspaces = cloud
        ? (await workspaceList({ repoSlug: project.repoSlug, includeDesign: true })).filter(row => isCloudWorkspace(row.id))
        : fresh.workspaces;
      const sharedSlug = projects.some(p => p.id !== project.id && p.repoSlug === project.repoSlug);
      // 2. Bounce the active workspace if the user is currently inside the repo
      //    being removed — BEFORE deleting, so nothing points at a worktree
      //    mid-deletion and "Back" doesn't strand them on "No workspace
      //    selected". Land on another project, or clear (→ welcome) when none
      //    remain. Removing a different repo than the active one is a no-op here.
      const removedFolders = new Set<string>([
        project.repoRoot,
        ...workspaces.map((w) => w.path),
      ]);
      const ids = new Set(workspaces.map(ws => ws.id));
      const removedFolderRoots = [...removedFolders];
      const retainedRoots = [...(fresh.retainedRoots ?? []), ...removedFolderRoots.filter(folder => {
        const liveId = liveWorkspaceIdForFolder(folder);
        return liveId && !ids.has(liveId);
      })];
      const retainedChats = new Set(fresh.retainedChatIds);
      const folderBelongsToRemovedRepo = (folder: string) =>
        folderIsOwnedByProject(
          folder,
          project.id,
          projects,
          removedFolderRoots,
          retainedRoots,
        );
      if (
        activeFolderAtStart && (!activeChatId || !retainedChats.has(activeChatId)) &&
        folderBelongsToRemovedRepo(activeFolderAtStart)
      ) {
        const remaining = projects.filter((p) => p.id !== project.id);
        // Land on a REAL chat in the remaining project when one exists
        // (last-viewed there, else most-recent) — a null selection renders a
        // dead Conversation pane. Otherwise pin the scope and let the tab strip's
        // selection keeper auto-spawn a default chat (or fall through to the
        // welcome view when no projects remain).
        const nextRoot = remaining[0]?.repoRoot ?? null;
        const restoreId = selectChatToRestoreForFolder(
          useWorkspaceStore.getState(),
          nextRoot,
        );
        if (nextRoot) {
          dispatch({
            type: "OPEN_WORKSPACE",
            folder: nextRoot,
            repoRoot: nextRoot,
            chatId: restoreId,
          });
        } else {
          dispatch({ type: "CLEAR_WORKSPACE_TARGET" });
        }
      }

      /** Chats in these folders that the window counts to somebody else. */
      const chatsToKeep = (roots: string[]) => chats.filter(chat =>
        roots.some(root => folderIsWithinRoot(chat.folder, root)) &&
        (retainedChats.has(chat.id) || !folderIsOwnedByProject(chat.folder, project.id, projects, roots, retainedRoots)),
      ).map(chat => chat.id);
      const deletedChats = new Set<string>();
      const deleteChats = (roots: string[]) => {
        for (const chat of chats) {
          if (retainedChats.has(chat.id) || deletedChats.has(chat.id) ||
              !folderIsOwnedByProject(chat.folder, project.id, projects, roots, retainedRoots)) continue;
          deletedChats.add(chat.id);
          dispatch({ type: "DELETE_CHAT", id: chat.id });
          // The engine deletes a Local folder's chats together with the folder.
          if (cloud) void dbDeleteChat(chat.id).catch(() => {});
        }
        if (deletedChats.size && deletedChats.size === chats.length) {
          setSetting(CHATS_BACKUP_KEY, []);
          setSetting(CHATS_TOMBSTONE_KEY, true);
        }
      };
      for (const ws of workspaces) {
        if (isLocalMainWorkspace(ws.id)) continue;
        if (!current()) return onOpenChange(false);
        try {
          await workspaceDelete({
            workspaceId: ws.id, includeBranch: false,
            ...(!cloud ? { expectedRepoRoot: project.repoRoot, registeredRoot: project.registeredRoot,
              expectedUncommitted: preview.counts.get(ws.id) ?? null, keepChats: chatsToKeep([ws.path]) } : {}),
          });
        } catch (error) {
          if (!cloud && current()) {
            setBusy(false);
            const next = await recheck();
            if (!next || !current()) return;
            setPreview(next);
            if (!next.failed && needsConfirmation(next)) return;
          }
          throw error;
        }
        if (!current()) return onOpenChange(false);
        commitWorkspaceDeleted(ws);
        deleteChats([ws.path]);
        forgetWorkspaceVisibility(ws.id);
        if (!cloud && !retainedRoots.includes(ws.path)) forgetAdoptedWorktree(ws.path);
      }
      if (!current()) return onOpenChange(false);
      if (!cloud) await removeProjectFromEngine(project, chatsToKeep(removedFolderRoots));
      forgetViewedWorkspaces([project.repoRoot]);
      if (!sharedSlug) {
        const main = [localMainWorkspaceId(project.repoSlug)];
        forgetLastRunActions(main);
        forgetPinnedWorkspaces(main);
        forgetSectionWorkspaces(main);
      }

      deleteChats(removedFolderRoots);

      // 5. Close the dialog before removing its target from the retained deck.
      onOpenChange(false);

      // 6. Drop the project from the registry + per-repo UI prefs, then tell
      //    every consumer (sidebar, settings repo list) to refresh.
      clearRepoPerformanceSnapshots(project.repoRoot);
      const keys = [project.repoRoot, ...workspaces.map(row => row.id)];
      clearChangesFilters(keys);
      forgetChangesSnapshots(keys);
      forgetReviewCachesForFolders(folderBelongsToRemovedRepo);
      forgetFileSearches(folderBelongsToRemovedRepo);
      for (const workspaceId of new Set([
        project.repoRoot,
        ...workspaces
          .filter((workspace) => folderBelongsToRemovedRepo(workspace.path))
          .map((workspace) => workspace.id),
      ])) {
        forgetPrCachesForWorkspace(workspaceId);
      }
      clearTerminalFolders(removedFolderRoots, project.id, retainedRoots);
      clearChatPaneFolders(removedFolderRoots, project.id, retainedRoots);
      if (!sharedSlug) {
        clearDashboardRepoFilter(project.repoSlug);
        forgetRepositoryVisibility(project.repoSlug);
      }
      forgetRepositoryCollapsed(project.id);
      dispatch({
        type: "REMOVE_REPO_UI_STATE",
        projectId: project.id,
        repoRoot: project.repoRoot,
        workspaceFolders: removedFolderRoots,
        retainedRoots,
      });
      removeProject(project.id, !cloud);
      clearRepoSettings(project.id);
      notifyProjectsChanged();
      notifyWorkspacesChanged(project.repoSlug);

      // 7. If that was the LAST project, re-root the engine at the empty
      //    sentinel. The engine stays rooted at the just-removed repo otherwise,
      //    so a paired web/remote peer would keep seeing it (and the desktop is
      //    now on the welcome screen anyway). Fire-and-forget — the bridge
      //    reconnects to the sentinel engine in the background.
      const noProjectsLeft =
        projects.filter((p) => p.id !== project.id).length === 0;
      if (noProjectsLeft) {
        void resetEngineToDefault().catch((err) => {
          console.warn("[Zeros] reset engine to default failed:", err);
        });
      }

      toast.success(`Removed ${project.name} from Zeros`);
    } catch {
      toast.error(`Couldn't remove ${project.name}`);
    } finally {
      removing.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(o) => {
        // Don't let an outside-click / Esc close the dialog mid-removal.
        if (!busy) onOpenChange(o);
      }}
    >
      <DialogContent className="max-w-[480px]">
        <DialogHeader>
          <DialogTitle>Remove {project.name}?</DialogTitle>
        </DialogHeader>
        <DialogBody className="gap-3">
          <DialogDescription className={cn("flex flex-col", (plainFolder || cloud) && "gap-3")} aria-busy={preview.checking}>
            {plainFolder ? (
              <span>This folder's chats will be permanently deleted from Zeros.</span>
            ) : cloud ? (
              <span>All your workspaces will be permanently deleted.</span>
            ) : total > 0 && (
              <span>{total} workspace{total === 1 ? "" : "s"} will be permanently deleted.</span>
            )}
            <span>
              {plainFolder || cloud ? "The source directory" : "The folder"}{" "}
              <span className="break-all">{project.repoRoot}</span> will not be modified.
            </span>
          </DialogDescription>
          {warnings.length > 0 && (
            <div className="bg-bg1-raised rounded-lg py-0.5" aria-live="polite">
              {warnings.slice(0, 3).map(row => {
                const count = preview.counts.get(row.id);
                const name = <strong className="text-fg1 min-w-0 truncate font-medium">{workspaceLabel(row)}</strong>;
                return (
                  <MessageRow key={row.id} tone="warning">
                    <span className="flex items-center gap-1">
                      {count == null
                        ? <><span className="shrink-0">Couldn’t check </span>{name}</>
                        : <>{name}<span className="shrink-0"> has {count} uncommitted file{count === 1 ? "" : "s"}</span></>}
                    </span>
                  </MessageRow>
                );
              })}
              {warnings.length > 3 && <div className="text-fg2 flex min-h-8 items-center ml-3 pl-6 text-xs leading-4.5">and {warnings.length - 3} more</div>}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <Button
            variant="secondary"
            onClick={() => onOpenChange(false)}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => void handleRemove()}
            disabled={busy || preview.checking}
          >
            {busy && <ZerosSpinner size={16} tone="inherit" />}
            Remove
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
