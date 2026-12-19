// "Install MCPs for [view] in <Org>": This computer, Myself, the organization
// and a searchable Repositories submenu. A view needing attention carries one
// amber dot right beside its label (D24, D32): no count, and a spoken label.
// The current view is named by the trigger; its row has the selected fill and
// no tick (D24).

import { useState } from "react";
import { ChevronDownIcon } from "lucide-react";

import { cn } from "../../../shared/ui/cn";
import { Button } from "../../../shared/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../../shared/ui/primitives/dropdown-menu";
import { defaultFilter } from "cmdk";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../../../shared/ui/primitives/command";
import { KbdKeys } from "../../../shared/ui/primitives/kbd";
import type { Project } from "../../../state/projects-store";
import { prefetchSettingsForRepo } from "../../settings/use-settings";
import { githubRepositoryOfRemote, type CustomizeViewId } from "./customize-view-model";

/** The one attention mark: an amber dot with an accessible name. */
export function AttentionDot({ className }: { className?: string }) {
  return (
    <span data-attention-dot="" className={cn("inline-flex shrink-0 items-center", className)}>
      <span aria-hidden="true" className="bg-yellow-text size-1.5 rounded-full" />
      <span className="sr-only">Needs attention</span>
    </span>
  );
}

/** The search matches a row's names (its keywords), never its view id, so
 * "ac" keeps acme/app and not "Repo A" (Cust-Keyboard #1). */
export const repositoryFilter = (value: string, search: string, keywords?: string[]) =>
  defaultFilter(keywords?.length ? keywords.join(" ") : value, search);

/** GitHub repositories grouped by account, first; a checkout here that is one
 * of them joins its row; other checkouts are "Only on this computer" (Cust-MCP-Repo-view #1). */
export function repositoryGroups<P extends Pick<Project, "id" | "originUrl">>(githubRepos: readonly { value: string; label: string }[], localRepos: readonly P[]) {
  const checkouts = new Map<string, P>();
  for (const project of localRepos) {
    const repository = githubRepositoryOfRemote(project.originUrl);
    if (repository && !checkouts.has(repository)) checkouts.set(repository, project);
  }
  const groups: { owner: string; repos: { repo: { value: string; label: string }; checkout: P | null }[] }[] = [];
  const joined = new Set<string>();
  for (const repo of githubRepos) {
    const owner = repo.value.split("/")[0] ?? repo.value;
    const checkout = checkouts.get(repo.value.toLowerCase()) ?? null;
    if (checkout) joined.add(checkout.id);
    const group = groups.find((candidate) => candidate.owner === owner);
    if (group) group.repos.push({ repo, checkout });
    else groups.push({ owner, repos: [{ repo, checkout }] });
  }
  return { groups, localOnly: localRepos.filter((project) => !joined.has(project.id)) };
}

export function CustomizeViewPicker({ view, label, organizationName, myself = true, localRepos, githubRepos, githubError, githubDisconnected = false, attention, onChange, onWarmRepositories, onOpenGithubSettings }: {
  view: CustomizeViewId;
  label: string;
  /** The organization view's name, or null when no organization has a cloud. */
  organizationName: string | null;
  /** Offer Myself: false while the signed-in account's organization has no cloud (D90). */
  myself?: boolean;
  localRepos: readonly Project[];
  /** Organization repositories, undefined until read. */
  githubRepos: readonly { value: string; label: string }[] | undefined;
  githubError?: string | null;
  /** The read failed because the organization has no connected cloud GitHub. */
  githubDisconnected?: boolean;
  attention: ReadonlySet<CustomizeViewId>;
  onChange: (view: CustomizeViewId) => void;
  /** Pointer or focus on Repositories: read the catalog ahead of the click. */
  onWarmRepositories: () => void;
  /** Settings › the organization's GitHub connections. */
  onOpenGithubSettings: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  // The key hints show once the person uses keys in the submenu, not for a
  // pointer (Cust-Keyboard #1, Cust-MCP-Repo-view #1).
  const [usingKeys, setUsingKeys] = useState(false);
  const repoAttention = [...attention].some((id) => id.startsWith("gh:") || id.startsWith("repo:"));
  const otherAttention = [...attention].some((id) => id !== view);
  const choose = (next: CustomizeViewId) => { onChange(next); setOpen(false); setQuery(""); setUsingKeys(false); };
  // Each view says who gets its servers (Cust-MCP-Scope).
  const top: { id: CustomizeViewId; label: string; where?: string; hint: string }[] = [
    { id: "local", label: "This computer", hint: "Sessions on this computer only" },
    // D90: Myself and the organization appear once the organization has cloud.
    ...(myself ? [{ id: "user" as const, label: "Myself", ...(organizationName ? { where: `in ${organizationName}` } : {}), hint: "Your own sessions, here and in the cloud" }] : []),
    ...(organizationName ? [{ id: "org" as const, label: organizationName, hint: `Everyone in ${organizationName}` }] : []),
  ];
  const { groups, localOnly } = repositoryGroups(githubRepos ?? [], localRepos);
  // No GitHub connected, or read without an error and empty: the organization has no GitHub yet.
  const noGithub = !!organizationName && (githubDisconnected || (githubRepos !== undefined && githubRepos.length === 0 && !githubError));
  return (
    <DropdownMenu open={open} onOpenChange={(next) => { setOpen(next); if (!next) { setQuery(""); setUsingKeys(false); } }}>
      <DropdownMenuTrigger asChild>
        <Button variant="accent" size="title" aria-label={`Install MCPs for ${label}${otherAttention ? ", another view needs attention" : ""}`} className="max-w-60 gap-1">
          <span className="min-w-0 truncate">{label}</span>
          {otherAttention ? <AttentionDot /> : null}
          <ChevronDownIcon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-72">
        <DropdownMenuRadioGroup value={view} onValueChange={(next) => choose(next as CustomizeViewId)}>
          {top.map((item) => (
            <DropdownMenuRadioItem key={item.id} value={item.id} indicator="selected">
              <span className="flex min-w-0 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate">{item.label}</span>
                  {item.where ? <span className="text-fg3 shrink-0">{item.where}</span> : null}
                  {attention.has(item.id) ? <AttentionDot /> : null}
                </span>
                <span className="text-fg3 truncate text-3xxs leading-4">{item.hint}</span>
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger className="gap-2" onPointerEnter={onWarmRepositories} onFocus={onWarmRepositories}>
            <span className="min-w-0 truncate">Repositories</span>
            {repoAttention ? <AttentionDot /> : null}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent
            className="w-84 p-0"
            // Opening from the keyboard focuses the submenu itself (Radix
            // replaces any open-focus handler); hand that focus to the search
            // so typing filters and cmdk owns the arrows and Enter.
            onFocus={(event) => { if (event.target === event.currentTarget) event.currentTarget.querySelector<HTMLInputElement>("[data-slot='command-input']")?.focus(); }}
          >
            <Command
              loop
              filter={repositoryFilter}
              // The menu would take letters for typeahead and arrows for its
              // own rows; the search owns them here.
              onKeyDown={(event) => { if (event.key !== "Escape" && event.key !== "Tab") { event.stopPropagation(); setUsingKeys(true); } }}
            >
              <CommandInput value={query} onValueChange={(next) => { setQuery(next); setUsingKeys(true); }} placeholder="Search repositories…" aria-label="Search repositories" />
              <CommandList>
                <CommandEmpty>{githubError && !githubDisconnected && !localRepos.length ? githubError : "No repositories match."}</CommandEmpty>
                {groups.map((group) => (
                  <CommandGroup key={group.owner} heading={`${group.owner} · GitHub`}>
                    {group.repos.map(({ repo, checkout }) => {
                      // A repository checked out here opens its checkout view,
                      // which lists what it gets on GitHub too (D84).
                      const id: CustomizeViewId = checkout ? `repo:${checkout.id}` : `gh:${repo.value}`;
                      // A joined row is also the repository's GitHub view: a
                      // saved gh: view and its cloud servers' attention land here.
                      const github: CustomizeViewId = `gh:${repo.value}`;
                      return (
                        <CommandItem key={id} value={id} keywords={[repo.label]} current={view === id || view === github} onSelect={() => choose(id)}
                          {...(checkout ? { onPointerEnter: () => prefetchSettingsForRepo(checkout.repoRoot) } : {})} className="gap-2">
                          <span className="min-w-0 truncate">{repo.label}</span>
                          {attention.has(id) || attention.has(github) ? <AttentionDot /> : null}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ))}
                {localOnly.length ? (
                  <CommandGroup heading="Only on this computer">
                    {localOnly.map((project) => {
                      const id = `repo:${project.id}` as const;
                      return (
                        <CommandItem key={id} value={id} keywords={[project.name, project.repoSlug]} current={view === id} onSelect={() => choose(id)}
                          onPointerEnter={() => prefetchSettingsForRepo(project.repoRoot)} className="gap-2">
                          <span className="min-w-0 truncate">{project.name}</span>
                          {attention.has(id) ? <AttentionDot /> : null}
                          {groups.length && !githubRepositoryOfRemote(project.originUrl) ? <span className="text-fg3 ml-auto shrink-0 text-3xxs">Not on GitHub</span> : null}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null}
              </CommandList>
              {/* Keys the search owns, once keys are in use (Cust-Keyboard #1). */}
              {usingKeys ? <div data-customize-picker-keys="" className="border-border1 text-fg3 text-3xxs flex items-center gap-3 border-t px-3 py-2 leading-4">
                <span className="inline-flex items-center gap-1"><KbdKeys keys="↑↓" />to move</span>
                <span className="inline-flex items-center gap-1"><KbdKeys keys="↵" />to pick</span>
                <span className="inline-flex items-center gap-1"><KbdKeys keys="←" />back</span>
              </div> : null}
              {noGithub ? (
                // No GitHub connected to the organization (Cust-MCP-Repo-view #4).
                <div className="border-border1 flex flex-col items-start gap-2 border-t px-3 py-2.5" data-customize-no-github="">
                  <p className="text-fg2 m-0 text-3xxs leading-4">Connect GitHub to see the repositories {organizationName} can use in cloud chats.</p>
                  <Button variant="secondary" size="compact" onClick={() => { setOpen(false); onOpenGithubSettings(); }}>Connect GitHub</Button>
                </div>
              ) : query ? null : (
                // Where the list comes from; while filtering, only the keys stay (Cust-Keyboard #1).
                <p className="border-border1 text-fg3 m-0 border-t px-3 py-2.5 text-3xxs leading-5">
                  {organizationName ? `From the GitHub accounts connected to ${organizationName} and the repositories on this computer. ` : "The repositories on this computer."}
                  {organizationName ? (
                    <Button variant="accent" size="inline" onClick={() => { setOpen(false); onOpenGithubSettings(); }}>GitHub settings</Button>
                  ) : null}
                </p>
              )}
            </Command>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
