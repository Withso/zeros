// Settings → Models: Favorites (up to seven models, in picker order, one with
// the Default stamp) and All models (one card per connected agent, three per
// row, every model a pill). Click a pill to add or remove it; drag a pill onto
// a spot or a tile, a tile onto another tile, or the stamp onto a tile. Empty
// spots always show, so adding never moves a tile.

import React from "react";
import { Check, Plus, Search } from "lucide-react";

import { cn } from "@/renderer/shared/ui/cn";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives/dropdown-menu";
import { Button } from "@/renderer/shared/ui/primitives/button";
import { Input } from "@/renderer/shared/ui/primitives/input";
import { Pill } from "@/renderer/shared/ui/primitives/pill";
import { Switch } from "@/renderer/shared/ui/primitives/switch";
import type { ChatEffort } from "../../state/store";
import type { InitializeResponse } from "../../platform/bridge/agent-events";
import { AgentIcon } from "../agent/agent-icon";
import type { ConnectedAgentModels } from "../agent/connected-agent-models";
import {
  addFavorite,
  FAVORITES_SIZE,
  makeDefault,
  moveFavorite,
  removeFavorite,
  replaceFavorite,
  starterModelFor,
  useFavorites,
  type DockEntry,
} from "../agent/model-dock";
import {
  agentFamily,
  agentSupportsFast,
  displayModelLabel,
  effortLabel,
  effortLevelsFor,
  modelsForAgent,
} from "../agent/model-catalog";
import {
  resolveModelConfiguration,
  setModelPreference,
  useModelPreferencesVersion,
} from "../agent/model-preferences";
import { SettingsSection } from "./settings-ui";

export type ProviderModels = ConnectedAgentModels;

const DRAG_TYPE = "application/x-zeros-favorite";
type DragPayload = { kind: "tile"; index: number } | { kind: "stamp" } | { kind: "pill"; entry: DockEntry };

function readDrag(event: React.DragEvent): DragPayload | null {
  try {
    return JSON.parse(event.dataTransfer.getData(DRAG_TYPE)) as DragPayload;
  } catch {
    return null;
  }
}

function startDrag(event: React.DragEvent, payload: DragPayload) {
  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(payload));
  event.dataTransfer.effectAllowed = "move";
}

/** Accepts a drop of our own payload, with a hover state while one is over. */
function useDropTarget(onDrop: (payload: DragPayload) => void) {
  const [over, setOver] = React.useState(false);
  return {
    over,
    props: {
      onDragOver: (event: React.DragEvent) => {
        if (!event.dataTransfer.types.includes(DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      },
      onDragLeave: () => setOver(false),
      onDrop: (event: React.DragEvent) => {
        setOver(false);
        const payload = readDrag(event);
        if (!payload) return;
        event.preventDefault();
        onDrop(payload);
      },
    },
  };
}

const sameEntry = (a: DockEntry, b: DockEntry) => a.agentId === b.agentId && a.model === b.model;

/** A favorite keeps its name while its agent is signed out. */
function modelLabel(providers: readonly ProviderModels[], entry: DockEntry): string {
  const listed = providers.find((p) => p.agent.id === entry.agentId)?.models ?? modelsForAgent(entry.agentId, null);
  const option = listed.find((m) => m.value === entry.model);
  return displayModelLabel(entry.agentId, option?.label ?? entry.model);
}

/** Antigravity lists its models, and each model's levels, per account rather
 *  than in the bundled catalog; hand that list to the catalog helpers. */
function accountCatalog(providers: readonly ProviderModels[], entry: DockEntry): InitializeResponse | null {
  if (agentFamily(entry.agentId) !== "antigravity") return null;
  const option = providers.find((p) => p.agent.id === entry.agentId)?.models.find((m) => m.value === entry.model);
  return option ? ({ protocolVersion: 1, _meta: { models: [option] } } as InitializeResponse) : null;
}

/** Effort radio list and Fast switch for one favorite's model. */
function ModelOptionsItems({ entry, catalog }: { entry: DockEntry; catalog: InitializeResponse | null }) {
  useModelPreferencesVersion();
  const levels = effortLevelsFor(entry.agentId, entry.model, catalog);
  const { effort, fast } = resolveModelConfiguration(entry.agentId, entry.model, catalog);
  const fastSupported = agentSupportsFast(entry.agentId, entry.model, catalog);
  return (
    <>
      {levels.length > 0 && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <span className="flex-1">Effort</span>
            <span className="text-fg3">{effortLabel(entry.agentId, effort)}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup
              value={effort}
              onValueChange={(value) => setModelPreference(entry.agentId, entry.model, { effort: value as ChatEffort }, catalog)}
            >
              {levels.map((level) => (
                <DropdownMenuRadioItem key={level} value={level}>{effortLabel(entry.agentId, level)}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {fastSupported && (
        <DropdownMenuItem
          onSelect={(event) => {
            event.preventDefault();
            setModelPreference(entry.agentId, entry.model, { fast: !fast }, catalog);
          }}
        >
          <span className="flex-1">Fast</span>
          <Switch checked={fast} tabIndex={-1} aria-hidden className="pointer-events-none" />
        </DropdownMenuItem>
      )}
    </>
  );
}

/** Agent and Model submenus. Picking a model calls onPick; picking an agent
 *  either calls onAgent (tile: swap to its starter) or only moves the Model
 *  submenu to that agent (+ menu). */
function AgentModelItems({
  providers,
  agentId,
  model,
  onAgent,
  onPick,
  keepOpenOnAgent = false,
}: {
  providers: readonly ProviderModels[];
  agentId: string;
  model: string | null;
  onAgent: (agentId: string) => void;
  onPick: (entry: DockEntry) => void;
  /** The + menu stays open after an agent is picked, so its model comes next. */
  keepOpenOnAgent?: boolean;
}) {
  const provider = providers.find((p) => p.agent.id === agentId);
  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <span className="flex-1">Agent</span>
          <span className="text-fg3 flex items-center gap-1.5">
            <AgentIcon agentId={agentId} iconUrl={provider?.agent.icon ?? null} size={12} />
            {provider?.agent.name ?? agentId}
          </span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuRadioGroup value={agentId} onValueChange={onAgent}>
            {providers.map(({ agent }) => (
              <DropdownMenuRadioItem key={agent.id} value={agent.id}
                onSelect={keepOpenOnAgent ? (event) => event.preventDefault() : undefined}>
                <AgentIcon agentId={agent.id} iconUrl={agent.icon ?? null} size={14} />
                {agent.name}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger disabled={!provider || provider.models.length === 0}>
          <span className="flex-1">Model</span>
          <span className="text-fg3 max-w-32 truncate">
            {model ? modelLabel(providers, { agentId, model }) : "Choose"}
          </span>
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-80 overflow-y-auto">
          <DropdownMenuRadioGroup value={model ?? ""} onValueChange={(value) => onPick({ agentId, model: value })}>
            {(provider?.models ?? []).map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                {displayModelLabel(agentId, option.label)}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </>
  );
}

function FavoriteTile({
  entry,
  index,
  count,
  label,
  isDefault,
  providers,
  justAdded,
}: {
  entry: DockEntry;
  index: number;
  count: number;
  label: string;
  isDefault: boolean;
  providers: readonly ProviderModels[];
  justAdded: boolean;
}) {
  useModelPreferencesVersion();
  const catalog = accountCatalog(providers, entry);
  const { effort } = resolveModelConfiguration(entry.agentId, entry.model, catalog);
  const hasEffort = effortLevelsFor(entry.agentId, entry.model, catalog).length > 0;
  const iconUrl = providers.find((p) => p.agent.id === entry.agentId)?.agent.icon;
  const drop = useDropTarget((payload) => {
    if (payload.kind === "tile") moveFavorite(payload.index, index);
    else if (payload.kind === "stamp") makeDefault(index);
    else replaceFavorite(index, payload.entry);
  });
  const swapAgent = (agentId: string) => {
    if (agentId === entry.agentId) return;
    const models = providers.find((p) => p.agent.id === agentId)?.models ?? [];
    const model = starterModelFor({ id: agentId, models });
    if (model) replaceFavorite(index, { agentId, model });
  };
  return (
    <div className="flex w-24 flex-col items-center gap-1.5" {...drop.props}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            draggable
            onDragStart={(event) => startDrag(event, { kind: "tile", index })}
            aria-label={`${label}${isDefault ? ", default" : ""}`}
            className={cn(
              "flex h-auto w-full flex-col items-center gap-1 rounded-lg px-1 pt-2 pb-1.5 font-normal whitespace-normal [&_svg]:size-7",
              drop.over && "bg-selected-bg",
            )}
          >
            <span className="flex size-8 items-center justify-center overflow-hidden">
              <span className={cn("flex", justAdded && "animate-in fade-in-0 slide-in-from-bottom-2 duration-slow ease-standard")}>
                <AgentIcon agentId={entry.agentId} iconUrl={iconUrl} size={28} />
              </span>
            </span>
            <span className="text-fg1 w-full truncate text-center text-xs leading-4.5" title={label}>{label}</span>
            <span className="text-fg3 text-3xxs leading-4">{hasEffort ? effortLabel(entry.agentId, effort) : " "}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-62">
          <DropdownMenuItem disabled={isDefault} onSelect={() => makeDefault(index)}>
            <span className="flex-1">Make default</span>
            {isDefault && <Check aria-hidden className="text-fg2" />}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <AgentModelItems
            providers={providers}
            agentId={entry.agentId}
            model={entry.model}
            onAgent={swapAgent}
            onPick={(next) => replaceFavorite(index, next)}
          />
          <ModelOptionsItems entry={entry} catalog={catalog} />
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={count <= 1}
            onSelect={() => removeFavorite(index)}
            className="text-red-text focus:text-red-text"
          >
            Remove from favorites
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {isDefault && (
        <span
          draggable
          onDragStart={(event) => startDrag(event, { kind: "stamp" })}
          title="Drag onto another model to make it the default"
          className="border-accent-text/30 bg-accent-bg text-accent-on-bg cursor-grab rounded-sm border px-1 font-mono text-3xxs leading-4 tracking-wider uppercase"
        >
          Default
        </span>
      )}
    </div>
  );
}

function EmptySpot({ index, providers }: { index: number; providers: readonly ProviderModels[] }) {
  const [agentId, setAgentId] = React.useState<string | null>(null);
  const shownAgent = agentId && providers.some((p) => p.agent.id === agentId) ? agentId : providers[0]?.agent.id ?? null;
  const drop = useDropTarget((payload) => {
    if (payload.kind === "pill") addFavorite(payload.entry, index);
    else if (payload.kind === "tile") moveFavorite(payload.index, index);
  });
  return (
    <div className="flex w-24 flex-col items-center pt-2" {...drop.props}>
      <DropdownMenu onOpenChange={(open) => !open && setAgentId(null)}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            aria-label="Add a favorite"
            disabled={!shownAgent}
            className={cn(
              "border-border3 text-fg3 size-8 rounded-lg border border-dashed p-0 transition-colors duration-fast ease-out [&_svg]:size-3.5",
              drop.over && "border-accent text-accent-text",
            )}
          >
            <Plus aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        {shownAgent && (
          <DropdownMenuContent align="start" className="w-62">
            <AgentModelItems
              providers={providers}
              agentId={shownAgent}
              model={null}
              onAgent={setAgentId}
              keepOpenOnAgent
              onPick={(entry) => addFavorite(entry, index)}
            />
          </DropdownMenuContent>
        )}
      </DropdownMenu>
    </div>
  );
}

export function FavoritesSection({ providers }: { providers: readonly ProviderModels[] }) {
  const favorites = useFavorites();
  // The tile a click or drop just added, for its settle motion.
  const [count, setCount] = React.useState(favorites.entries.length);
  const added = favorites.entries.length > count ? favorites.entries.length - 1 : -1;
  React.useEffect(() => setCount(favorites.entries.length), [favorites.entries.length]);
  return (
    <SettingsSection title="Favorites" description="Shown in the model picker. The one marked Default starts new chats.">
      <div role="list" aria-label="Favorites" className="flex items-start gap-1 py-3">
        {Array.from({ length: FAVORITES_SIZE }, (_, index) => {
          const entry = favorites.entries[index];
          if (!entry) return <EmptySpot key={`spot-${index}`} index={index} providers={providers} />;
          return (
            <div role="listitem" key={`${entry.agentId}:${entry.model}`}>
              <FavoriteTile entry={entry} index={index} count={favorites.entries.length}
                label={modelLabel(providers, entry)} isDefault={index === favorites.defaultIndex}
                providers={providers} justAdded={index === added} />
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}

export function AllModelsSection({ providers }: { providers: readonly ProviderModels[] }) {
  const favorites = useFavorites();
  const [query, setQuery] = React.useState("");
  const needle = query.trim().toLowerCase();
  const full = favorites.entries.length >= FAVORITES_SIZE;
  const indexOf = (entry: DockEntry) => favorites.entries.findIndex((e) => sameEntry(e, entry));
  const cards = providers.flatMap(({ agent, models }) => {
    const shown = models.filter((m) => !needle || `${m.label} ${m.value} ${agent.name}`.toLowerCase().includes(needle));
    return shown.length > 0 ? [{ agent, shown }] : [];
  });
  return (
    <SettingsSection
      title="All models"
      action={
        <div className="relative w-60">
          <Search aria-hidden className="text-fg3 pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
          <Input size="compact" className="pl-7" placeholder="Search models" aria-label="Search models" value={query}
            onChange={(event) => setQuery(event.target.value)} />
        </div>
      }
    >
      <div className="grid grid-cols-3 gap-2">
        {cards.map(({ agent, shown }) => (
          <section key={agent.id} aria-label={agent.name}
            className="bg-bg1-raised border-border1 flex min-w-0 flex-col gap-2 rounded-lg border p-3">
            <h3 className="text-fg1 m-0 flex items-center gap-1.5 text-xs leading-4.5 font-medium">
              <AgentIcon agentId={agent.id} iconUrl={agent.icon ?? null} size={14} />
              <span className="truncate">{agent.name}</span>
            </h3>
            <div className="flex min-w-0 flex-wrap gap-1.5">
              {shown.map((model) => {
                const entry = { agentId: agent.id, model: model.value };
                const at = indexOf(entry);
                const favorite = at !== -1;
                const label = displayModelLabel(agent.id, model.label);
                return (
                  <Pill
                    key={model.value}
                    size="control"
                    aria-pressed={favorite}
                    title={label}
                    draggable={!favorite}
                    onDragStart={(event) => startDrag(event, { kind: "pill", entry })}
                    onClick={() => {
                      if (favorite) removeFavorite(at);
                      else if (!full) addFavorite(entry);
                    }}
                    aria-label={favorite ? `Remove ${label} from favorites` : `Add ${label} to favorites`}
                    className={cn(
                      "max-w-full",
                      favorite && "border-accent-text/40 bg-accent-bg text-accent-on-bg aria-pressed:bg-accent-bg aria-pressed:hover:bg-accent-bg",
                    )}
                  >
                    {favorite && <Check aria-hidden className="text-accent-on-bg" />}
                    <span className="truncate">{label}</span>
                  </Pill>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </SettingsSection>
  );
}
