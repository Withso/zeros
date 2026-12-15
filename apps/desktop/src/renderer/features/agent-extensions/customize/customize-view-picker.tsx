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
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "../../../shared/ui/primitives/command";
import type { Project } from "../../../state/projects-store";
import { prefetchSettingsForRepo } from "../../settings/use-settings";
import { RepositoryIcon } from "../../repositories/repository-icon";
import type { CustomizeViewId } from "./customize-view-model";

/** The one attention mark: an amber dot with an accessible name. */
export function AttentionDot({ className }: { className?: string }) {
  return (
    <span data-attention-dot="" className={cn("inline-flex shrink-0 items-center", className)}>
      <span aria-hidden="true" className="bg-yellow-text size-1.5 rounded-full" />
      <span className="sr-only">Needs attention</span>
    </span>
  );
}

export function CustomizeViewPicker({ view, label, organizationName, localRepos, githubRepos, githubError, attention, onChange, onWarmRepositories }: {
  view: CustomizeViewId;
  label: string;
  /** The organization view's name, or null when no organization has a cloud. */
  organizationName: string | null;
  localRepos: readonly Project[];
  /** Organization repositories, undefined until read. */
  githubRepos: readonly { value: string; label: string }[] | undefined;
  githubError?: string | null;
  attention: ReadonlySet<CustomizeViewId>;
  onChange: (view: CustomizeViewId) => void;
  /** Pointer or focus on Repositories: read the catalog ahead of the click. */
  onWarmRepositories: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const repoAttention = [...attention].some((id) => id.startsWith("gh:") || id.startsWith("repo:"));
  const otherAttention = [...attention].some((id) => id !== view);
  const choose = (next: CustomizeViewId) => { onChange(next); setOpen(false); setQuery(""); };
  // Each view says who gets its servers (Cust-MCP-Scope).
  const top: { id: CustomizeViewId; label: string; where?: string; hint: string }[] = [
    { id: "local", label: "This computer", hint: "Sessions on this computer only" },
    { id: "user", label: "Myself", ...(organizationName ? { where: `in ${organizationName}` } : {}), hint: "Your own sessions, here and in the cloud" },
    ...(organizationName ? [{ id: "org" as const, label: organizationName, hint: `Everyone in ${organizationName}` }] : []),
  ];
  return (
    <DropdownMenu open={open} onOpenChange={(next) => { setOpen(next); if (!next) setQuery(""); }}>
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
            className="w-72 p-0"
            // Opening from the keyboard focuses the submenu itself (Radix
            // replaces any open-focus handler); hand that focus to the search
            // so typing filters and cmdk owns the arrows and Enter.
            onFocus={(event) => { if (event.target === event.currentTarget) event.currentTarget.querySelector<HTMLInputElement>("[data-slot='command-input']")?.focus(); }}
          >
            <Command
              loop
              // The menu would take letters for typeahead and arrows for its
              // own rows; the search owns them here.
              onKeyDown={(event) => { if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation(); }}
            >
              <CommandInput value={query} onValueChange={setQuery} placeholder="Search repositories" aria-label="Search repositories" />
              <CommandList>
                <CommandEmpty>{githubError && !localRepos.length ? githubError : "No repositories match."}</CommandEmpty>
                {localRepos.length ? (
                  <CommandGroup heading="On this computer">
                    {localRepos.map((project) => {
                      const id = `repo:${project.id}` as const;
                      return (
                        <CommandItem key={id} value={`${project.name} ${project.repoSlug} ${id}`} current={view === id} onSelect={() => choose(id)}
                          onPointerEnter={() => prefetchSettingsForRepo(project.repoRoot)} className="gap-2">
                          <span className="bg-bg2-hover inline-flex size-3.5 shrink-0 items-center justify-center rounded-sm" aria-hidden="true">
                            <RepositoryIcon project={project} className="size-full rounded-sm" />
                          </span>
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="min-w-0 truncate">{project.name}</span>
                            {attention.has(id) ? <AttentionDot /> : null}
                          </span>
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null}
                {githubRepos?.length ? (
                  <CommandGroup heading={organizationName ? `${organizationName} on GitHub` : "On GitHub"}>
                    {githubRepos.map((repo) => {
                      const id = `gh:${repo.value}` as const;
                      return (
                        <CommandItem key={id} value={`${repo.label} ${id}`} current={view === id} onSelect={() => choose(id)} className="gap-1.5">
                          <span className="min-w-0 truncate">{repo.label}</span>
                          {attention.has(id) ? <AttentionDot /> : null}
                        </CommandItem>
                      );
                    })}
                  </CommandGroup>
                ) : null}
              </CommandList>
            </Command>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
