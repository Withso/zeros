import { useActiveOrganization, useTeams, getOrganizationStoreGeneration } from "../team/team-store";
import { OrganizationMcpPage } from "./mcp-organization-page";
import { usableCloudOrganization } from "../team/cloud-owner";
import type { OrganizationSummary } from "../team/control-plane";
// ──────────────────────────────────────────────────────────
// Customize page — agent capabilities, scoped User / per-repo
// ──────────────────────────────────────────────────────────
//
// PAGE: CustomizePage
// ROUTE: activePage === "customize" (Home rail row below Dashboard)
// PURPOSE: Personal Zeros MCP/Skills editing. Scope and category are durable;
// form identity includes the scope so drafts cannot move between repositories.

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDownIcon, CircleUser } from "lucide-react";

import { Tabs, TabsList, TabsTrigger } from "../../shared/ui/primitives/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { SELECT_CHEVRON, selectTriggerClassName } from "../../shared/ui/primitives/select";
import { RepositoryIcon } from "../repositories/repository-icon";
import { getSetting, setSetting } from "../../platform/settings";
import { useAuth } from "../auth";
import { useProjects } from "../../state/use-projects";
import type { Project } from "../../state/projects-store";
import { useInstantViewSwitch } from "../../shared/ui/use-instant-view-switch";
import { useScrollMemoryRef } from "../../shell/scroll-memory";
import { prefetchSettingsForRepo } from "../settings/use-settings";
import {
  decodeCustomizeScope,
  decodeCustomizeSelection,
  encodeCustomizeScope,
  CUSTOMIZE_CATEGORIES,
  type CustomizeCategory,
  type CustomizeScope,
} from "./customize-model";
import { CustomizeMcpSection } from "./customize-mcp";
import type { RawServer } from "./mcp-server-model";
import { McpServerFormPage } from "./mcp-server-form";
import { CustomizeExtensionsSection } from "./customize-extensions";
import { prefetchExtensions } from "./extensions-cache";
import { isFeatureEnabled } from "../../config/release-channel";
import { CustomizeRedesign } from "./customize/customize-redesign";

// ── Category model ───────────────────────────────────────
//
// Provider-native discovery remains a backend capability for a later UI.

const CATEGORY_LABELS = {
  mcp: "MCP servers",
  skills: "Skills",
};
const SELECTION_SETTING_KEY = "customize:selection";

const SCOPE_SETTING_KEY = "customize:active-scope";

/** The list⇄form navigation inside the page. Ephemeral (never persisted):
 *  a draft form must not survive a reload pointing at a stale index. */
type CustomizeView =
  | { kind: "list" }
  | { kind: "form"; server: RawServer | null; owner: string; connect?: boolean };

/** The validated, render-ready scope: user, or a LIVE project. */
export type ResolvedCustomizeScope =
  | { kind: "user" }
  | { kind: "repo"; project: Project };

// The Select trigger's own chrome at the fixed 160px width: a menu button,
// because the scope menu needs grouped two-line rows a Radix Select can't hold.
const SCOPE_TRIGGER_CLS = selectTriggerClassName("fixed", "shrink-0 gap-2");

function ScopePicker({
  scope,
  projects,
  onChange,
}: {
  scope: ResolvedCustomizeScope;
  projects: Project[];
  onChange: (scope: CustomizeScope) => void;
}) {
  const { session, email } = useAuth();
  const displayName = session?.user.name ?? email ?? "User";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Customize scope"
          className={SCOPE_TRIGGER_CLS}
        >
          <span className="flex min-w-0 flex-1 items-center gap-2">
            {scope.kind === "user" ? (
              <CircleUser className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <span
                className="bg-bg2-hover inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm"
                aria-hidden="true"
              >
                <RepositoryIcon
                  project={scope.project}
                  className="size-full rounded-sm"
                />
              </span>
            )}
            <span className="min-w-0 truncate text-left">
              {scope.kind === "user" ? displayName : scope.project.name}
            </span>
          </span>
          <ChevronDownIcon className={SELECT_CHEVRON} aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-60">
        <DropdownMenuItem
          onSelect={() => onChange({ kind: "user" })}
          className="items-start gap-2"
        >
          <CircleUser className="mt-0.5" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="text-fg1 truncate text-xs leading-4.5">User</span>
            <span className="text-fg3 truncate text-3xxs leading-4">{displayName}</span>
          </span>
          {scope.kind === "user" && (
            <Check className="text-fg1 mt-0.5 size-3.5 shrink-0" />
          )}
        </DropdownMenuItem>
        {projects.length > 0 && <DropdownMenuLabel>Repos</DropdownMenuLabel>}
        {projects.map((p) => (
          <DropdownMenuItem
            key={p.id}
            onSelect={() => onChange({ kind: "repo", projectId: p.id })}
            // Repo scopes read that repo's settings layer — warm it on hover
            // so the switch paints from a complete snapshot.
            onPointerEnter={() => prefetchSettingsForRepo(p.repoRoot)}
            className="items-start gap-2"
          >
            <span
              className="bg-bg2-hover mt-0.5 inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm"
              aria-hidden="true"
            >
              <RepositoryIcon project={p} className="size-full rounded-sm" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="text-fg1 truncate text-xs leading-4.5">{p.name}</span>
              <span className="text-fg3 truncate text-3xxs leading-4">{p.repoSlug}</span>
            </span>
            {scope.kind === "repo" && scope.project.id === p.id && (
              <Check className="text-fg1 mt-0.5 size-3.5 shrink-0" />
            )}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function LocalCustomizePage({
  surfaceActive = true,
}: {
  /** False while the Home deck keeps this page mounted but hidden. */
  surfaceActive?: boolean;
}) {
  const pageSurfaceRef = useRef<HTMLDivElement | null>(null);
  const { projects } = useProjects();

  // The persisted scope string is the source of truth; the RESOLVED scope is
  // re-validated against the live project list every render, so removing the
  // selected repo (or a stale persisted id) degrades to User with no dead view.
  const [scopeRaw, setScopeRaw] = useState<string>(() =>
    getSetting<string>(SCOPE_SETTING_KEY, "user"),
  );
  const projectIds = useMemo(
    () => new Set(projects.map((p) => p.id)),
    [projects],
  );
  const scope = useMemo<ResolvedCustomizeScope>(() => {
    const decoded = decodeCustomizeScope(scopeRaw, projectIds);
    if (decoded.kind === "user") return { kind: "user" };
    const project = projects.find((p) => p.id === decoded.projectId);
    return project ? { kind: "repo", project } : { kind: "user" };
  }, [scopeRaw, projectIds, projects]);
  const scopeKey = scope.kind === "user" ? "user" : `repo:${scope.project.id}`;

  const setScope = (next: CustomizeScope) => {
    const encoded = encodeCustomizeScope(next);
    setScopeRaw(encoded);
    setSetting(SCOPE_SETTING_KEY, encoded);
  };

  // When a persisted repo scope degrades to User (its repo was removed),
  // WRITE the fallback back — otherwise the stale "repo:<id>" lingers and
  // re-adding that repo in a later session would silently snap the page back
  // (discarding whatever the user was doing at User scope). The empty-at-boot
  // guard mirrors the settings page's repo redirect: an un-hydrated project
  // list must not eat a valid persisted scope.
  const prevProjectsLenRef = useRef(projects.length);
  useEffect(() => {
    const prevLen = prevProjectsLenRef.current;
    prevProjectsLenRef.current = projects.length;
    if (scopeRaw === "user") return;
    if (projects.length === 0 && prevLen === 0) return;
    if (decodeCustomizeScope(scopeRaw, projectIds).kind === "user") {
      setScopeRaw("user");
      setSetting(SCOPE_SETTING_KEY, "user");
    }
  }, [scopeRaw, projects.length, projectIds]);

  const [selection, setSelection] = useState(() =>
    decodeCustomizeSelection(getSetting(SELECTION_SETTING_KEY, null)),
  );
  const { category, provider } = selection;
  const select = (nextCategory: CustomizeCategory) => {
    const next = decodeCustomizeSelection({
      category: nextCategory,
    });
    setSelection(next);
    setSetting(SELECTION_SETTING_KEY, next);
    setView({ kind: "list" });
  };
  const [view, setView] = useState<CustomizeView>({ kind: "list" });
  const owner = `${scopeKey}:${scope.kind === "repo" ? scope.project.repoRoot : ""}:${category}:${provider}`;
  const activeView =
    view.kind === "form" && view.owner === owner
      ? view
      : { kind: "list" as const };
  const query = {
    category,
    provider,
    ...(scope.kind === "repo" ? { repoRoot: scope.project.repoRoot } : {}),
  };
  const warm = (nextCategory: CustomizeCategory) => {
    if (!surfaceActive) return;
    prefetchExtensions({
      ...query,
      ...decodeCustomizeSelection({
        category: nextCategory,
      }),
    });
  };

  // Include the form's TARGET so each edited server gets its own instant-view
  // + scroll-memory identity (editing #5 must not restore #0's offset).
  const viewKey = `${owner}:${
    activeView.kind === "form" ? `form:${activeView.server?.credential_id ?? activeView.server?.name ?? "new"}` : "list"
  }`;
  useInstantViewSwitch(`customize:${viewKey}`, pageSurfaceRef);
  const pageScrollRef = useScrollMemoryRef(`customize:${viewKey}`);

  return (
    <div
      ref={pageSurfaceRef}
      className="bg-bg1 flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden"
    >
      {/* The Settings shell: one centered 640px column under a 40px band. */}
      <div ref={pageScrollRef} className="min-h-0 flex-1 overflow-y-auto px-6">
        <div className="mx-auto flex w-full max-w-160 flex-col pt-10 pb-12">
          {activeView.kind === "form" ? (
            <McpServerFormPage
              key={viewKey}
              scope={scope}
              server={activeView.server}
              surfaceActive={surfaceActive}
              connectOnOpen={activeView.connect}
              onBack={() => setView({ kind: "list" })}
              onSaved={(repoRoot) => {
                const project = projects.find(row => row.repoRoot === repoRoot);
                setScope(project ? { kind: "repo", projectId: project.id } : { kind: "user" });
                setView({ kind: "list" });
              }}
            />
          ) : (
            <div className="flex flex-col gap-8">
              <header className="flex items-start justify-between gap-4">
                <div className="flex min-w-0 flex-col gap-1">
                  <h1 className="text-fg1 m-0 text-lg leading-6 font-medium">
                    Customize
                  </h1>
                  <p className="text-fg2 m-0 text-xs leading-4.5">
                    Tools and skills for your agents.
                  </p>
                </div>
                <ScopePicker
                  scope={scope}
                  projects={projects}
                  onChange={(next) => {
                    setView({ kind: "list" });
                    setScope(next);
                  }}
                />
              </header>

              <Tabs
                value={category}
                onValueChange={(v) => select(v as CustomizeCategory)}
              >
                <TabsList aria-label="Customize">
                  {CUSTOMIZE_CATEGORIES.map((id) => (
                    <TabsTrigger
                      key={id}
                      value={id}
                      onPointerEnter={() => warm(id)}
                      onFocus={() => warm(id)}
                    >
                      {CATEGORY_LABELS[id]}
                    </TabsTrigger>
                  ))}
                </TabsList>
              </Tabs>

              <div className="w-full">
                {category === "mcp" && provider === "zeros" ? (
                  <CustomizeMcpSection
                    key={scopeKey}
                    scope={scope}
                    surfaceActive={surfaceActive}
                    onNew={() => setView({ kind: "form", server: null, owner })}
                    onEdit={(server, connect) => setView({ kind: "form", server, owner, connect })}
                    onSwitchToUser={() => setScope({ kind: "user" })}
                  />
                ) : (
                  <CustomizeExtensionsSection
                    key={owner}
                    query={query}
                    surfaceActive={surfaceActive}
                  />
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** An organization whose MCP servers the control plane keeps gets their page;
 * the device entry, and a default organization without its cloud (the server
 * keeps none for it then), edit this computer's servers. */
export function customizeOwnerPage(organization: OrganizationSummary | null | undefined): "organization" | "device" {
  return usableCloudOrganization(organization) ? "organization" : "device";
}

export function CustomizePage({ surfaceActive = true }: { surfaceActive?: boolean }) {
  const organization = useActiveOrganization();
  const { me } = useTeams();
  // The redesign owns every owner behind its flag; each account and
  // organization gets a fresh instance so no state crosses owners.
  if (isFeatureEnabled("customize-redesign"))
    return <CustomizeRedesign key={`${getOrganizationStoreGeneration()}:${me?.user.id ?? ""}:${organization?.id ?? "local"}`} surfaceActive={surfaceActive} />;
  return customizeOwnerPage(organization) === "organization" && organization
    ? <OrganizationMcpPage key={`${getOrganizationStoreGeneration()}:${me?.user.id}:${organization.id}`} organization={organization} surfaceActive={surfaceActive} />
    : <LocalCustomizePage surfaceActive={surfaceActive} />;
}
