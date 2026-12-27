import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// ──────────────────────────────────────────────────────────
// AgentModelMenu — the unified agent + model dropdown
// ──────────────────────────────────────────────────────────
//
// One dropdown for both the chat composer and new-workspace dispatcher.
// It opens on Favorites (Settings → Models): up to seven models as a plain
// list, one click or ⌃⌘1–7 to switch. ← and → step through one list per
// connected agent and wrap back to Favorites; nothing on screen names the
// page. An always-focused search finds any model of any connected agent,
// grouped under a brand mark + agent title. Below the list sit the current
// model's Effort (⇧⌘/), Fast (⇧⌘E) and, when offered, Context. ⌘/ opens it
// from the composer. A favorite whose agent is signed out opens its sign-in.
//
// Universal search spans every connected agent.
//   - Picking a model under a DIFFERENT agent emits the full selection —
//     the host decides what an agent switch means (the dispatcher swaps the
//     pending selection; a started Local chat stages it for an in-place
//     switch; a started cloud chat opens a tab bound to that agent).
//   - `redirectCrossAgent`: other-agent rows announce the new-chat action in
//     their accessible name without adding another glyph to the requested row
//     anatomy.
//
// Pre-session, `modelsForAgent(agentId, null)` returns the stable curated rows
// that do not require account discovery. Account-qualified compatibility rows
// join only when the live provider marks them selectable.
// ──────────────────────────────────────────────────────────

import { AGENT_PROVIDER_IDS, AGENT_PROVIDERS, isAgentProviderId } from "@zeros/protocol/agent-providers";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { Check, ChevronRight, Settings } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import {
  MENU_ITEM_RADIUS,
  MENU_SURFACE_INSET,
} from "../../shared/ui/menu-surface";
import { ModelMetadata } from "./model-metadata";
import { Button, Kbd, Switch, Tooltip } from "@/renderer/shared/ui/primitives";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives/dropdown-menu";
import { SkeletonLine } from "@/renderer/shared/ui/primitives/skeleton";
import {
  Popover,
  PopoverAnchor,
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
  agentFamily,
  agentSupportsEffort,
  agentSupportsFast,
  catalogModelId,
  displayModelLabel,
  effectiveEffort,
  effectiveModelSpeed,
  effortLabel,
  effortLevelsFor,
  modelBlockedBy,
  modelBlockedReason,
  modelsForAgent,
  modelCatalogInitialize,
  resolveModelOption,
  type ModelOption,
} from "./model-catalog";
import { effectiveFavoriteModel, getFavoriteModel, getFavoriteSelection, useFavoritesVersion } from "./model-favorites";
import {
  rememberModelConfiguration,
  modelForNewChat,
} from "./new-chat-defaults";
import { FAVORITES_SIZE, useFavorites } from "./model-dock";
import { startBackgroundSignIn, supportsBackgroundSignIn, useBackgroundSignIn } from "./background-signin";
import {
  rememberedModelContext,
  resolveModelConfiguration,
  useModelPreferencesVersion,
  type ModelConfiguration,
} from "./model-preferences";
import { claimShortcutPriority } from "./shortcut-priority";
import { favoriteModelIndex } from "../../shared/lib/navigation-shortcuts";
import { useShortcut, useShortcutText } from "../../state/shortcuts";
import { useSelectedOpenCodeModels } from "./opencode-model-selection";
import { AgentIcon } from "./agent-icon";
import { hasConfirmedAgents, useAgentsSnapshot } from "./agents-cache";
import { isSelectableAgent } from "./agent-runnable";
import { cloudFailureMessage } from "@zeros/protocol/cloud-v2-relay";
import { modelContextOptions, type ContextSizeOption } from "@zeros/protocol/model-context";
import { useEnabledAgents } from "./enabled-agents";
import { pickDefaultAgent } from "../settings/default-agent";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import type { InitializeResponse } from "../../platform/bridge/agent-events";
import { acpInventoryChoices, advertisedSessionModels, withAccountEfforts, type SelectSessionOption } from "./session-config-options";
import { useAcpModelInventory } from "./use-acp-model-inventory";
import { loadAcpModelInventory } from "./acp-model-inventory-client";
import { useAccountModels } from "./account-model-cache";
import { useActiveOrganization } from "../team/team-store";
import { agentModelOwner } from "../team/personal-organization";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { providerAuthRevision, subscribeProviderAuth } from "../../platform/provider-auth-state";
import { requestProviderSettings, requestUserSettingsSection } from "../settings/settings-navigation";
import { useWorkspaceStore } from "../../state/workspace-store";

/** A resolved agent + model choice. `model` is always concrete here — a row
 *  IS a model. */
export interface AgentModelSelection {
  agentId: string;
  agentName: string;
  model: string | null;
  modelLabel?: string;
}

const NO_AGENTS: BridgeRegistryAgent[] = [];
/** Catalog groups follow the provider display order. Unknowns follow. */
const familyOrder = (family: string) => isAgentProviderId(family) ? AGENT_PROVIDER_IDS.indexOf(family) : 9;
const familyTitle = (family: string) => isAgentProviderId(family) ? AGENT_PROVIDERS[family].productName : "";
/** Section labels ("Reasoning", "Options", "Model", each agent group) are the
 *  menu label (12px medium fg3); 28px tall so they keep the row rhythm. Every
 *  label and row text starts 12px in: a 4px inset plus 8px row padding. */
const MODEL_SECTION_HEADING = "text-fg3 flex h-7 items-center text-3xxs leading-4 font-medium";
/** The picker itself. */
const MODEL_PICKER_WIDTH = "w-72 max-w-[calc(100vw-1rem)]";
/** The 28px menu row. */
const MODEL_ROW_HEIGHT = "min-h-7 py-1";
const MODEL_COMMAND_ITEM_STACK =
  "[&_[cmdk-list-sizer]]:flex [&_[cmdk-list-sizer]]:flex-col";

interface AgentGroup {
  agent: BridgeRegistryAgent;
  family: string;
  models: ModelOption[];
  /** Why none of them can be picked. */
  reason?: string;
}

/** An agent of another computer, with the models that computer lists. */
export type OfferedAgent = Pick<BridgeRegistryAgent, "id" | "name"> & Pick<AgentGroup, "models" | "reason">;

/** One flattened, searchable model row. */
interface Row {
  agent: BridgeRegistryAgent;
  family: string;
  model: ModelOption;
  unavailable?: boolean;
  reason?: string;
}

function effortLevelsForRow(row: Row) {
  return (
    row.model.effortLevels ??
    effortLevelsFor(row.agent.id, row.model.value, null)
  );
}

/** Antigravity lists each model, and its effort levels, per account rather
 *  than in the bundled catalog, and another computer lists its own; hand that
 *  one model to the catalog helpers. */
function rowCatalog(row: Row, elsewhere: boolean): InitializeResponse | null {
  return elsewhere || row.family === "antigravity" ? { protocolVersion: 1, _meta: { models: [row.model], ...(elsewhere && { modelsElsewhere: true }) } } : null;
}

function rowSupportsEffort(row: Row): boolean {
  return effortLevelsForRow(row).length > 0;
}

function rowSupportsFast(row: Row): boolean {
  return typeof row.model.supportsFast === "boolean"
    ? row.model.supportsFast
    : agentSupportsFast(row.agent.id, row.model.value, null);
}

function agentTitle(agent: BridgeRegistryAgent, family: string): string {
  return agent.name?.trim() || familyTitle(family) || family || agent.id;
}

/** What the picker CALLS an agent. Rows are grouped by curated family, so the
 *  catalog's own title wins ("Cursor", not the registry's longer "Cursor
 *  Agent"); a family without one falls back to the registry name. Selection
 *  still reports `agentTitle` — the host persists the registry's name. */
function groupTitle(agent: BridgeRegistryAgent, family: string): string {
  return familyTitle(family) || agentTitle(agent, family);
}

/** Four rows still on their way. */
const MODEL_BARS = [96, 120, 80, 108].map((width) => (
  <div key={width} className={cn("flex items-center px-3", MODEL_ROW_HEIGHT)}>
    <SkeletonLine className="h-3" style={{ width }} />
  </div>
));

export function AgentModelMenu({
  agents: agentsProp,
  offered,
  onManageOffered,
  agentsPending = false,
  agentsFailed = false,
  onReadAgents,
  place,
  organizationLocal = false,
  initialize = null,
  value,
  onSelect,
  onConfigure,
  open,
  onOpenChange,
  triggerTooltip = "Model",
  redirectCrossAgent = false,
  liveModel,
  discoveryCwd,
  selectedModelsByAgent: otherSelectedModels,
  onCloseFocus,
  footer,
  dockShortcuts = false,
  children,
}: {
  /** Registry snapshot override (the dispatcher passes its own). When
   *  omitted, the shared agents cache is used (the chat composer). */
  agents?: BridgeRegistryAgent[] | null;
  /** The whole list, as another computer gives it, in place of this Mac's own
   *  agents and models. The person's favorites count for what it offers. */
  offered?: readonly OfferedAgent[];
  /** Edit opens that computer's agents in Settings, for someone who may change them. */
  onManageOffered?: () => void;
  /** The workspace's registry has not answered yet (a cloud workspace still waking). */
  agentsPending?: boolean;
  /** `agents` could not be read and nothing is known. This Mac's own registry says so itself. */
  agentsFailed?: boolean;
  /** Reads them again after a failure, for a favorite chosen meanwhile. */
  onReadAgents?: () => void;
  /** The chat and its workspace. A favorite that waits for the agents is forgotten when it changes. */
  place?: string;
  organizationLocal?: boolean;
  /** Live capability snapshot for the active chat's agent. Other agent groups
   *  have no active session here and intentionally use the curated fallback. */
  initialize?: InitializeResponse | null;
  /** The current agent + model (drives the collapsed selected row + ✓).
   *  `model: null` resolves to the agent's effective favorite. */
  value: {
    agentId: string | null;
    model: string | null;
    /** Null: as the agent starts it, on a computer that doesn't say how. */
    effort: ModelConfiguration["effort"] | null;
    fast: boolean;
    speed?: ChatSpeed;
  } | null;
  onSelect: (next: AgentModelSelection) => void;
  /** Applies an inline configuration change to the selected chat/dispatcher.
   *  `changed` is the part the person changed. */
  onConfigure: (configuration: ModelConfiguration, changed: Partial<ModelConfiguration>) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Tooltip label on the trigger (empty ⇒ no tooltip). */
  triggerTooltip?: string;
  /** When true (a started cloud chat), picking a model under a DIFFERENT
   *  agent opens a new chat tab instead of switching in place. */
  redirectCrossAgent?: boolean;
  liveModel?: SelectSessionOption;
  /** Local selection target. Undefined when discovery is unavailable. */
  discoveryCwd?: string | null;
  /** Confirmed Settings selections for this owner, keyed by provider. */
  selectedModelsByAgent?: ReadonlyMap<string, readonly string[]>;
  /** Called when the menu closes by a pick or Escape, so the host can put the
   *  caret back in its composer. A click elsewhere keeps that click's focus. */
  onCloseFocus?: () => void;
  footer?: React.ReactNode;
  /** ⌘/, ⇧⌘/, ⇧⌘E and ⌃⌘1–7 work while focus is in the trigger's composer. */
  dockShortcuts?: boolean;
  /** The trigger element (rendered via PopoverTrigger asChild). */
  children: React.ReactNode;
}) {
  const snapshot = useAgentsSnapshot();
  const { isEnabled } = useEnabledAgents();
  const registry: BridgeRegistryAgent[] | null = offered ? NO_AGENTS : agentsProp !== undefined ? agentsProp : snapshot;
  const failed = !offered && (agentsFailed || !!registry && registry === snapshot && registry.length === 0 && !hasConfirmedAgents());
  const hasOpenCode = registry?.some(agent => agent.id === "opencode") ?? false;
  const selectedOpenCodeModels = useSelectedOpenCodeModels(hasOpenCode);
  const selectedModelsByAgent = useMemo(() => hasOpenCode
    ? new Map(otherSelectedModels).set("opencode", selectedOpenCodeModels.map(model => model.value))
    : otherSelectedModels, [hasOpenCode, otherSelectedModels, selectedOpenCodeModels]);
  // Re-render on any ★ change (this menu reads favorites across families,
  // which a per-family hook can't cover).
  useFavoritesVersion();
  const modelPreferencesVersion = useModelPreferencesVersion();

  const organization = useActiveOrganization();
  const authRevision = useSyncExternalStore(subscribeProviderAuth, providerAuthRevision, providerAuthRevision);
  const discoveryAvailable = discoveryCwd !== undefined && !isCloudWorkspace(discoveryCwd);
  const discoveryAgents = useMemo(() => discoveryAvailable ? (registry ?? []).filter(agent =>
    agent.managedAcp && isEnabled(agent.id, agent.beta)) : [], [registry, isEnabled, discoveryAvailable]);
  const owner = agentModelOwner(organization);
  const discoveryScope = JSON.stringify([owner, discoveryCwd]);
  const [discoveryTarget, setDiscoveryTarget] = useState<{ scope: string; agentId: string } | null>(null);
  // Antigravity lists the models of the signed-in account from the saved
  // list (account-model-cache.ts): never loaded or refreshed on open, so the
  // picker doesn't flicker. Other managed agents load on demand.
  const accountAgent = discoveryAgents.find(agent => agentFamily(agent.id) === "antigravity") ?? null;
  const accountModels = useAccountModels(accountAgent?.id ?? null, owner);
  const inventoryAgent = discoveryAgents.find(agent => agent !== accountAgent && agent.id === (discoveryTarget?.scope === discoveryScope
    ? discoveryTarget.agentId : value?.agentId));
  const inventoryAgentId = inventoryAgent?.id ?? null;
  const selectedInventoryIds = inventoryAgentId ? selectedModelsByAgent?.get(inventoryAgentId) : undefined;
  const { models: inventoryModels, selectedModelIds, loading: inventoryLoading } = useAcpModelInventory({
    active: open && !!inventoryAgent,
    agentId: inventoryAgentId,
    owner,
    workspaceId: discoveryCwd,
    placement: discoveryAvailable ? "local" : "cloud",
    selectionRevision: JSON.stringify([authRevision, modelPreferencesVersion, selectedInventoryIds,
      inventoryAgent?.installedVersion, inventoryAgent?.version]),
    load: loadAcpModelInventory,
  });

  // Resolve the star from the complete workspace registry, just like New Chat.
  // A saved default retains its identity even while its provider needs sign-in.
  const defaultAgent = pickDefaultAgent(registry ?? []);
  const defaultFamily = agentFamily(defaultAgent?.id ?? null);
  const hasSavedDefault = !!getFavoriteModel(defaultAgent?.id);
  const defaultValue = defaultAgent ? modelForNewChat(defaultAgent.id) : null;
  const defaultOption = useMemo(() => defaultAgent && defaultValue
    ? resolveModelOption(defaultAgent.id, defaultValue, modelCatalogInitialize(defaultAgent.id, value?.agentId, initialize))
    : null, [defaultAgent, defaultValue, value?.agentId, initialize]);

  const rowUnavailable = useCallback(({ agent, reason }: Pick<AgentGroup, "agent" | "reason">, model: ModelOption) => offered ? !!reason :
    !isEnabled(agent.id, agent.beta) || !isSelectableAgent(agent) || model.selectable === false || modelBlockedBy(agent, model) !== null, [isEnabled, offered]);

  // Only confirmed connections supply selectable models. The chat's persisted
  // identity stays on the trigger while its provider needs configuration.
  const groups = useMemo<AgentGroup[]>(() => {
    if (offered) return offered.map(({ id, name, models, reason }) => ({ agent: { id, name } as BridgeRegistryAgent, family: agentFamily(id), reason, models: [...models] }));
    const fromRegistry = (registry ?? [])
      .filter((a) => isEnabled(a.id, a.beta) && isSelectableAgent(a))
      .map((agent) => {
        const catalog = modelCatalogInitialize(agent.id, value?.agentId, initialize);
        const fromAccount = agent === accountAgent;
        const ownedModels = fromAccount ? accountModels?.models : agent.id === inventoryAgentId ? inventoryModels : undefined;
        const managedHere = discoveryAvailable && agent.managedAcp;
        const confirmedIds = (managedHere ? selectedModelsByAgent?.get(agent.id) : undefined) ??
          (ownedModels ? (fromAccount ? accountModels?.selectedModelIds : selectedModelIds) : catalog?._meta?.selectedModelIds);
        const models = liveModel && agent.id === value?.agentId
          ? withAccountEfforts(advertisedSessionModels(liveModel, confirmedIds),
              fromAccount ? acpInventoryChoices(ownedModels, undefined, null) : undefined)
          : managedHere
            ? acpInventoryChoices(ownedModels, confirmedIds, agent.id === value?.agentId ? value?.model ?? null : null)
            : modelsForAgent(agent.id, catalog, agent, organizationLocal, selectedOpenCodeModels);
        // A cloud workspace lists only what its paying login shares; Local
        // keeps a plan's ineligible models visible but disabled.
        const sharedOnly = catalog?._meta?.cloudModelScope?.startsWith("cloud/") === true;
        const family = agentFamily(agent.id) || (managedHere || liveModel && agent.id === value?.agentId ? agent.id : "");
        return { agent, family, models: sharedOnly ? models.filter(model => model.selectable !== false) : models };
      })
      .filter((g) => g.family !== "" && g.models.length > 0);
    // Retain only the effective default when it cannot currently be selected.
    // Its disabled row explains the star without expanding cloud consent or
    // turning a disconnected provider's catalog into selectable choices.
    if (hasSavedDefault && defaultAgent && defaultOption && !defaultAgent.managedAcp && !(liveModel && defaultAgent.id === value?.agentId) &&
      !(defaultFamily === "codex" && defaultOption.liveRequired)) {
      const group = fromRegistry.find(group => group.agent.id === defaultAgent.id);
      if (group && !group.models.some(model => model.value === defaultOption.value)) {
        group.models = [...group.models, { ...defaultOption, selectable: false }];
      } else if (!group) {
        fromRegistry.push({ agent: defaultAgent, family: defaultFamily, models: [{ ...defaultOption, selectable: false }] });
      }
    }
    return fromRegistry.sort(
        (a, b) => familyOrder(a.family) - familyOrder(b.family),
      );
  }, [offered, organizationLocal, registry, isEnabled, value?.agentId, value?.model, initialize, hasSavedDefault, defaultAgent, defaultFamily, defaultOption,
    liveModel, accountAgent, accountModels, inventoryAgentId, inventoryModels, selectedModelIds, selectedModelsByAgent, selectedOpenCodeModels, discoveryAvailable]);

  // Favorites, resolved against what can run here. The store seeds and
  // keeps them; the picker only reads.
  const dock = useFavorites();
  const favoriteOf = useCallback((group: AgentGroup | undefined, model: string) => group?.models.find((option) => option.value === model) ??
    (offered ? group?.models.find((option) => option.value && catalogModelId(group.agent.id, option.value) === catalogModelId(group.agent.id, model)) : undefined), [offered]);
  const groupOf = useCallback((agentId: string) => groups.find((candidate) => candidate.agent.id === agentId) ??
    groups.find((candidate) => candidate.family !== "" && candidate.family === agentFamily(agentId)), [groups]);
  /** A computer that has none of them to choose shows all it has instead. */
  const showsAll = useMemo(() => !!offered && !dock.entries.some(({ agentId, model }) => {
    const group = groupOf(agentId);
    return !group?.reason && !!favoriteOf(group, model);
  }), [dock, favoriteOf, groupOf, offered]);

  const currentManaged = discoveryAgents.some(agent => agent.id === value?.agentId);
  const currentFamily = agentFamily(value?.agentId ?? null) || (liveModel || currentManaged ? value?.agentId ?? "" : "");

  // Search resets on every outer open, so the picker opens on Favorites.
  const [search, setSearch] = useState("");
  useEffect(() => {
    if (open) setSearch("");
  }, [open]);

  // True while the query is non-empty: results from every connected agent
  // replace the list.
  const searching = search.trim().length > 0;

  // Row-highlight mode:
  //   "idle"    → show cmdk selection (used on open for the active model,
  //               and while searching to always mark the first result)
  //   "pointer" → pointer is INSIDE the list — cmdk selection follows the
  //               pointer and is visible (via hover + compound variant)
  //   "left"    → pointer has LEFT the list — suppress cmdk selection so
  //               nothing stays highlighted (the "sticky hover" fix)
  //   "kb"      → arrow keys are active — show cmdk selection
  // Transitions: open→idle, pointerEnter→pointer, pointerLeave→left,
  //   arrow→kb, pointerMove(while kb)→pointer.
  const [hlMode, setHlMode] = useState<"idle" | "pointer" | "left" | "kb">(
    "idle",
  );
  useEffect(() => {
    if (open) setHlMode("idle");
  }, [open]);
  // While searching, every keystroke changes the row set; keep the first
  // result highlighted ("idle" mode) so Enter always picks something.
  useEffect(() => {
    if (searching) setHlMode("idle");
  }, [searching, search]);

  const showCmdkSelection =
    hlMode === "idle" || hlMode === "pointer" || hlMode === "kb";

  // A non-empty query searches ALL agents by model label/id or agent title.
  // Empty search intentionally returns no cmdk rows: the selected-model
  // browser below is the sole default row.
  const rows = useMemo<Row[]>(() => {
    if (!searching && !showsAll) return [];
    const q = search.trim().toLowerCase();
    return groups
      .flatMap((g) =>
        g.models.map((model) => ({
          agent: g.agent,
          family: g.family,
          model,
          reason: g.reason,
          unavailable: rowUnavailable(g, model),
        })),
      )
      .filter(
        (r) =>
          r.model.label.toLowerCase().includes(q) ||
          r.model.value.toLowerCase().includes(q) ||
          agentTitle(r.agent, r.family).toLowerCase().includes(q),
      );
  }, [groups, showsAll, search, searching, rowUnavailable]);

  // The row carrying the ✓: the current agent's current model (null model ⇒
  // its effective favorite, matching what the trigger pill displays).
  const activeModel =
    value?.model ??
    (value?.agentId && !offered ? effectiveFavoriteModel(value.agentId) : null);

  // Retain a retired model only for a confirmed connected provider. A signed-
  // out chat keeps its identity on the pill, with other connected providers
  // available through the catalog and search.
  const activeRow: Row | null = (() => {
    if (!value?.agentId || !activeModel) return null;
    const group =
      groups.find((candidate) => candidate.agent.id === value.agentId) ??
      groups.find((candidate) => candidate.family === currentFamily);
    if (!group) return null;
    const model = group.models.find((option) => option.value === activeModel) ??
      // One its computer doesn't list goes by its id: this app's name for it could be another model's.
      (offered ? { value: activeModel, label: activeModel, effortLevels: [], supportsFast: false } : null) ??
      resolveModelOption(value.agentId, activeModel, initialize, selectedOpenCodeModels) ?? {
        value: activeModel,
        label: activeModel,
        ...(currentFamily === "opencode" ? { selectable: false } : {}),
      };
    if (model.liveRequired && group.family === "codex" && !group.models.includes(model)) return null;
    return {
      agent: group.agent,
      family: currentFamily,
      model,
      unavailable: rowUnavailable(group, model),
    };
  })();

  // The editor shows what this exact model will actually run: `effectiveEffort`
  // is the same clamp the composer pill's label and the spawn env apply, so a
  // stored tier the current ladder no longer advertises reads identically in
  // all three places instead of "Ultracode" on the pill and "Max" in here.
  // An Antigravity chat's levels come from the account list, not the session.
  const activeAccountCatalog = activeRow ? rowCatalog(activeRow, !!offered) : null;
  const activeCatalog = activeAccountCatalog ?? initialize;
  const speedCatalog = offered ? activeCatalog : initialize;
  const activeSpeed = value?.agentId
    ? effectiveModelSpeed(value.agentId, activeModel, speedCatalog, value.speed, value.fast)
    : "off";
  const activeConfiguration: ModelConfiguration | null =
    value?.agentId && activeModel
      ? {
          effort: effectiveEffort(
            value.agentId,
            activeModel,
            value.effort ?? "high",
            activeCatalog,
          ),
          speed: activeSpeed,
          fast: activeSpeed !== "off",
          ...activeContext(value.agentId, activeModel, activeRow?.model, initialize),
        }
      : null;
  const canConfigureActive =
    (!!activeAccountCatalog || (!liveModel && !currentManaged)) &&
    !!value?.agentId &&
    !!activeModel &&
    !activeRow?.unavailable &&
    (agentSupportsEffort(value.agentId, activeModel, activeCatalog) ||
      agentSupportsFast(value.agentId, activeModel, speedCatalog) || !!activeRow?.model.supportsUltrafast ||
      !!modelContextOptions(activeRow?.model));

  // The favorites show before the agents answer. Effort and Fast can't be set until then, but keep their place, so
  // the models don't move when they come. While nothing is chosen on Create, the default model decides.
  // On the very first start nothing names a model yet; most have both.
  const waiting = registry === null && !failed;
  const awaited = waiting && (dock.entries.length > 0 || !agentsPending) ? value?.agentId ? value : getFavoriteSelection() : null;
  const awaitedModel = awaited && (awaited.model ?? effectiveFavoriteModel(awaited.agentId));
  const awaitedOptions = awaited
    ? +agentSupportsEffort(awaited.agentId, awaitedModel, initialize) + +agentSupportsFast(awaited.agentId, awaitedModel, initialize)
    : waiting && !agentsPending && dock.entries.length === 0 ? 2 : 0;

  /** What this app remembers a model's effort and speed under. */
  const rememberedAs = (agentId: string, model: string) => offered ? catalogModelId(agentId, model) : model;
  const configureActive = (next: Partial<ModelConfiguration>) => {
    if (!value?.agentId || !activeModel || !activeConfiguration) return;
    const speed = next.speed ?? activeSpeed;
    const configuration = { ...activeConfiguration, ...next, speed, fast: speed !== "off" };
    rememberModelConfiguration(value.agentId, rememberedAs(value.agentId, activeModel), next, activeCatalog);
    onConfigure(configuration, next);
  };

  const favoriteRows = dock.entries.map((entry, index) => {
    const group = groupOf(entry.agentId), model = favoriteOf(group, entry.model);
    const row: Row | null = group && model
      ? { agent: group.agent, family: group.family, model, unavailable: rowUnavailable(group, model) }
      : null;
    const provider = registry?.find((agent) => agent.id === entry.agentId);
    const fullLabel = model?.label ?? resolveModelOption(entry.agentId, entry.model, null)?.label ?? entry.model;
    const label = displayModelLabel(entry.agentId, fullLabel);
    const active = !!row && currentFamily === row.family && activeModel === row.model.value;
    return { entry, index, row, label, fullLabel, active, iconUrl: provider?.icon ?? null, agentName: provider?.name || familyTitle(agentFamily(entry.agentId)) || entry.agentId };
  }).filter(({ row }) => !offered || (!!row && !row.unavailable));
  const extraRow = activeRow && !favoriteRows.some((favorite) => favorite.active) ? activeRow : null;
  // The model a computer's agent starts with has no name here. It stands above the favorites.
  const startGroup = offered && !showsAll ? groups.find((group) => group.agent.id === value?.agentId) : undefined;
  const startRow = startGroup?.models[0]?.value === "" ? { agent: startGroup.agent, family: startGroup.family, model: startGroup.models[0] } : null;

  // ← → step through one list per connected agent and wrap back to Favorites.
  // A shortcut only: nothing on screen names the page, and every open starts
  // on Favorites.
  const pageAgents = useMemo(() => offered ? showsAll ? [] : groups.map((group) => group.agent) : (registry ?? [])
    .filter((agent) => isEnabled(agent.id, agent.beta) && isSelectableAgent(agent) &&
      (agentFamily(agent.id) !== "" || (discoveryAvailable && !!agent.managedAcp)))
    .sort((a, b) => familyOrder(agentFamily(a.id) || a.id) - familyOrder(agentFamily(b.id) || b.id)),
  [groups, offered, registry, showsAll, isEnabled, discoveryAvailable]);
  const [page, setPage] = useState(0);
  useEffect(() => {
    if (open) setPage(0);
  }, [open]);
  const pageAgent = page > 0 ? pageAgents[page - 1] ?? null : null;
  useEffect(() => {
    if (pageAgent?.managedAcp && pageAgent !== accountAgent && discoveryAvailable) setDiscoveryTarget({ scope: discoveryScope, agentId: pageAgent.id });
  }, [pageAgent, accountAgent, discoveryAvailable, discoveryScope]);
  const pageGroup = pageAgent ? groups.find((group) => group.agent.id === pageAgent.id) ?? null : null;
  const pageRows: Row[] = pageGroup
    ? pageGroup.models.map((model) => ({ agent: pageGroup.agent, family: pageGroup.family, model, reason: pageGroup.reason, unavailable: rowUnavailable(pageGroup, model) }))
    : [];
  // Placeholder rows only before an agent's very first list arrives.
  const pageLoading = !!pageAgent && pageRows.length === 0 && (pageAgent === accountAgent
    ? accountModels === null
    : pageAgent.id === inventoryAgentId && inventoryLoading);
  const turnPage = (step: 1 | -1) => {
    const count = pageAgents.length + 1;
    setPage((current) => (current + step + count) % count);
    setHlMode("idle");
  };

  /** In place of the list, or of "none", while the agents have not answered. */
  const unanswered = failed ? <div role="status" className="text-fg2 px-3 py-2 text-xs">Couldn’t load agents.</div>
    : registry !== null ? null
    : agentsPending ? <div role="status" className="text-fg2 px-3 py-2 text-xs">Agents appear when the workspace is ready.</div>
    : <div aria-busy="true" className="flex flex-col py-1">{MODEL_BARS}</div>;

  const hasFooter = !offered || !!onManageOffered || !showsAll;
  const openSettings = (section: string) => {
    requestUserSettingsSection(section);
    useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
    onOpenChange(false);
  };

  const returnFocusOnCloseRef = useRef(false);
  const pick = (row: Row) => {
    if (row.unavailable) return;
    onSelect({
      agentId: row.agent.id,
      agentName: agentTitle(row.agent, row.family),
      model: row.model.value,
      ...(row.agent.managedAcp ? { modelLabel: row.model.label } : {}),
    });
    returnFocusOnCloseRef.current = true;
    onOpenChange(false);
  };

  // A favorite whose agent is signed out closes the picker and opens that
  // agent's sign-in in place: a card above the pill (Chat-Pick-17). Once the
  // sign-in succeeds the chat switches to that favorite; Esc or a click away
  // keeps the current model.
  const [signInCard, setSignInCard] = useState<SignInTarget | null>(null);
  const signInFor = (favorite: (typeof favoriteRows)[number]) => {
    const { agentId, model } = favorite.entry;
    onOpenChange(false);
    setSignInCard({ agentId, model, agentName: favorite.agentName, iconUrl: favorite.iconUrl });
  };
  const signInCardRef = useRef(signInCard);
  signInCardRef.current = signInCard;
  const startSignIn = async (target: SignInTarget): Promise<string | null> => {
    if (!supportsBackgroundSignIn(target.agentId)) {
      // No sign-in that runs from the chat (Antigravity, OpenCode): the
      // agent's own Settings page is the fallback.
      setSignInCard(null);
      requestProviderSettings(target.agentId);
      useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
      return null;
    }
    const result = await startBackgroundSignIn(target.agentId);
    if (!result.ok) return result.error ?? "Sign-in didn't finish. Try again.";
    if (signInCardRef.current === target) {
      setSignInCard(null);
      onSelect({ agentId: target.agentId, agentName: target.agentName, model: target.model });
    }
    return null;
  };
  // Before the agents answer nobody knows whether one is signed in, so a choice waits for that. The last one counts.
  const known = !!offered || (registry !== null && !failed);
  const [kept, setKept] = useState<{ agentId: string; model: string; byKey: boolean } | null>(null);
  const chooseFavorite = (favorite: (typeof favoriteRows)[number], byKey = false) => {
    const { row, entry } = favorite;
    if (!known) {
      setKept({ agentId: entry.agentId, model: entry.model, byKey });
      if (failed) onReadAgents?.();
    } else if (!row || row.unavailable) signInFor(favorite);
    else if (byKey) onSelect({ agentId: row.agent.id, agentName: agentTitle(row.agent, row.family), model: row.model.value });
    else pick(row);
  };
  const isKept = ({ entry }: (typeof favoriteRows)[number], choice = kept) => entry.agentId === choice?.agentId && entry.model === choice.model;
  const chooseKept = useRef((_choice: NonNullable<typeof kept>) => {});
  chooseKept.current = (choice) => {
    const favorite = favoriteRows.find((candidate) => isKept(candidate, choice));
    if (favorite) chooseFavorite(favorite, choice.byKey);
  };
  const valueKey = JSON.stringify([value?.agentId, value?.model]);
  const keptFor = useRef({ open, dockShortcuts, place, valueKey });
  // One choice is dealt with once: those same changes can render again before the state is cleared.
  const settled = useRef<typeof kept>(null);
  useEffect(() => {
    const last = keptFor.current;
    keptFor.current = { open, dockShortcuts, place, valueKey };
    if (!kept || settled.current === kept) return;
    const left = (last.open && !open) || (last.dockShortcuts && !dockShortcuts) || last.place !== place;
    // The answer itself may change the value: Create sets its default, a new chat repairs its agent.
    if (!left && !known && last.valueKey === valueKey) return;
    settled.current = kept;
    setKept(null);
    // After those changes, which other effects of this same answer make.
    if (known && !left) queueMicrotask(() => chooseKept.current(kept));
  }, [kept, known, open, dockShortcuts, place, valueKey]);

  // Claims global shortcut priority while open so bare digits type into
  // search instead of toggling a background question card.
  const contentRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    return claimShortcutPriority();
  }, [open]);

  // An open Effort / Fast / Context submenu: a click outside closes only it.
  const [submenuOpen, setSubmenuOpen] = useState<string | null>(null);
  useEffect(() => {
    if (!open) setSubmenuOpen(null);
  }, [open]);
  const submenuProps = (name: string) => ({
    open: submenuOpen === name,
    onOpenChange: (next: boolean) => setSubmenuOpen((current) => next ? name : current === name ? null : current),
  });

  // Composer shortcuts, while focus is in this trigger's composer or picker:
  // ⌘/ opens the picker, ⇧⌘/ cycles effort, ⇧⌘E toggles Fast, ⌃⌘1–7 switch
  // to a favorite.
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const hasKeyboard = useCallback(() => {
    const focus = document.activeElement;
    return !!focus && (!!triggerRef.current?.closest("[data-composer-ask]")?.contains(focus) || !!contentRef.current?.contains(focus));
  }, []);
  const composerKeys = { enabled: dockShortcuts, capture: true, once: true, when: hasKeyboard };
  useShortcut("open-model-picker", () => {
    if (open) returnFocusOnCloseRef.current = true;
    onOpenChange(!open);
  }, composerKeys);
  useShortcut("cycle-model-effort", () => {
    const levels = canConfigureActive && activeRow && activeConfiguration ? effortLevelsForRow(activeRow) : [];
    if (levels.length === 0) return false;
    const index = value?.effort === null ? -1 : levels.indexOf(activeConfiguration!.effort as (typeof levels)[number]);
    configureActive({ effort: levels[(index + 1) % levels.length] });
  }, composerKeys);
  useShortcut("toggle-model-fast", () => {
    if (!canConfigureActive || !activeRow || !activeConfiguration || !rowSupportsFast(activeRow)) return false;
    configureActive({ speed: activeSpeed === "off" ? "fast" : "off" });
  }, composerKeys);
  const favoriteKeyRef = useRef<(index: number) => boolean>(() => false);
  favoriteKeyRef.current = (wanted) => {
    // One that a computer doesn't offer keeps its number, so that a key is the same model everywhere.
    const favorite = wanted < FAVORITES_SIZE && favoriteRows.find(({ index }) => index === wanted);
    if (!favorite) return false;
    chooseFavorite(favorite, true);
    return true;
  };
  useEffect(() => {
    if (!dockShortcuts) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const index = favoriteModelIndex(event);
      if (event.repeat || index === null || !hasKeyboard() || !favoriteKeyRef.current(index)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dockShortcuts, hasKeyboard]);

  const configurationFor = (row: Row, isActive: boolean) =>
    isActive && activeConfiguration
      ? activeConfiguration
      : resolveModelConfiguration(row.agent.id, rememberedAs(row.agent.id, row.model.value),
        rowCatalog(row, !!offered) ?? modelCatalogInitialize(row.agent.id, value?.agentId, initialize));
  const metadataOf = (row: Row, isActive: boolean) => rowMetadata(row, configurationFor(row, isActive), isActive && value?.effort === null);
  const firstKey = (favoriteRows[0]?.index ?? 0) + 1, lastKey = firstKey + favoriteRows.length - 1;
  const shortcutRange = lastKey > firstKey ? `⌃⌘${firstKey}–${lastKey}` : `⌃⌘${firstKey}`;
  /** One that a computer doesn't offer leaves a gap. */
  const keysInARow = favoriteRows.length > 0 && favoriteRows.at(-1)!.index + 1 === lastKey;

  return (
    <>
    <SignInCard
      target={signInCard}
      anchorRef={triggerRef}
      onSignIn={startSignIn}
      onDismiss={() => setSignInCard(null)}
      onCloseFocus={onCloseFocus}
    />
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          returnFocusOnCloseRef.current = false;
          setSignInCard(null);
        }
        onOpenChange(nextOpen);
      }}
    >
      <Tooltip label={triggerTooltip} disabled={open}>
        <PopoverTrigger asChild ref={triggerRef}>{children}</PopoverTrigger>
      </Tooltip>
      <PopoverContent
        ref={contentRef}
        side="top"
        align="start"
        sideOffset={6}
        data-model-picker
        className={cn(
          "bg-bg1 flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-y-auto px-1 pt-1 pb-0",
          MODEL_PICKER_WIDTH, !hasFooter && "pb-1",
        )}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current
            ?.querySelector<HTMLInputElement>("[cmdk-input]")
            ?.focus();
        }}
        onInteractOutside={(event) => {
          if (submenuOpen) event.preventDefault();
        }}
        onEscapeKeyDown={() => { returnFocusOnCloseRef.current = true; }}
        // Never restore focus to the trigger pill (an unrelated ring). After a
        // pick or Escape the keyboard goes back to the composer instead.
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (!returnFocusOnCloseRef.current) return;
          returnFocusOnCloseRef.current = false;
          onCloseFocus?.();
        }}
      >
        {/* Two layers, as the frame draws them: the models and their options
            sit in an inner card; Edit and the favorite keys stay outside it. */}
        <div data-model-picker-panel className="bg-bg3 border-border2 flex min-h-0 flex-col overflow-hidden rounded-lg border">
        <Command
          shouldFilter={false}
          loop
          className="h-auto min-w-0 rounded-none bg-transparent"
          defaultValue={value?.agentId && activeModel ? `${value.agentId}:${activeModel}` : undefined}
          onKeyDown={(e) => {
            if (/^Arrow(Down|Up)$|^(Home|End)$/.test(e.key)) setHlMode("kb");
            if (!searching && (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
              !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
              e.preventDefault();
              turnPage(e.key === "ArrowRight" ? 1 : -1);
            }
          }}
        >
          <CommandInput value={search} onValueChange={setSearch} onClear={() => setSearch("")} placeholder="Search models" />
          {groups.length > 0 || (!offered && dock.entries.length > 0) || pageAgents.length > 0 ? (
            <CommandList
              data-model-page={searching ? "search" : pageAgent ? pageAgent.id : "favorites"}
              className={cn("max-h-[320px] py-1", MODEL_COMMAND_ITEM_STACK)}
              onPointerEnter={() => setHlMode("pointer")}
              onPointerLeave={() => setHlMode("left")}
              onPointerMove={() => {
                if (hlMode === "kb") setHlMode("pointer");
              }}
            >
              {searching && (unanswered ?? <CommandEmpty>No models match “{search.trim()}”</CommandEmpty>)}
              {searching || showsAll ? rows.map((row, index) => {
                const isActive = currentFamily === row.family && activeModel === row.model.value;
                const key = `${row.agent.id}:${row.model.value}`;
                return (
                  <Fragment key={key}>
                    {rows[index - 1]?.agent.id !== row.agent.id && (
                      <div data-model-section-heading="agent" className={cn(MODEL_SECTION_HEADING, "gap-1.5 px-3")}>
                        <AgentIcon agentId={row.agent.id} iconUrl={row.agent.icon ?? null} size={12} className="shrink-0" />
                        <span data-model-section-title>{groupTitle(row.agent, row.family)}</span>
                      </div>
                    )}
                    <ModelRowItem
                      value={key}
                      row={row}
                      configuration={configurationFor(row, isActive)}
                      metadata={metadataOf(row, isActive)}
                      isActive={isActive}
                      redirects={redirectCrossAgent && row.family !== currentFamily}
                      showIcon={false}
                      showCheck={showsAll}
                      highlightMode={hlMode}
                      showCmdkSelection={showCmdkSelection}
                      onPick={() => pick(row)}
                    />
                  </Fragment>
                );
              }) : pageAgent ? (
                // Bars while the list loads; a failed check keeps their
                // height (nothing to click) so the picker never jumps.
                pageLoading || pageRows.length === 0 ? (
                  <div
                    data-model-page-loading={pageLoading ? "" : undefined}
                    data-model-page-failed={pageLoading ? undefined : ""}
                    aria-busy={pageLoading ? "true" : undefined}
                    aria-label={pageLoading ? undefined : `${groupTitle(pageAgent, agentFamily(pageAgent.id))} models are unavailable`}
                    role={pageLoading ? undefined : "status"}
                    className="flex flex-col"
                  >
                    {MODEL_BARS}
                  </div>
                ) : pageRows.map((row) => {
                  const isActive = currentFamily === row.family && activeModel === row.model.value;
                  const key = `${row.agent.id}:${row.model.value}`;
                  return (
                    <ModelRowItem
                      key={key}
                      value={key}
                      row={row}
                      configuration={configurationFor(row, isActive)}
                      metadata={metadataOf(row, isActive)}
                      isActive={isActive}
                      redirects={redirectCrossAgent && row.family !== currentFamily}
                      showIcon={false}
                      highlightMode={hlMode}
                      showCmdkSelection={showCmdkSelection}
                      onPick={() => pick(row)}
                    />
                  );
                })
              ) : (
                <>
                  {startRow && (
                    <ModelRowItem
                      value={`${startRow.agent.id}:`}
                      row={startRow}
                      configuration={configurationFor(startRow, false)}
                      metadata={[]}
                      isActive={activeModel === ""}
                      redirects={false}
                      highlightMode={hlMode}
                      showCmdkSelection={showCmdkSelection}
                      onPick={() => pick(startRow)}
                    />
                  )}
                  {favoriteRows.map((favorite) => {
                    const { row, index } = favorite;
                    const metadata = row
                      ? metadataOf(row, favorite.active)
                      : favoriteMetadata(favorite.entry.agentId, favorite.entry.model);
                    return (
                      <ListItem
                        key={`${favorite.entry.agentId}:${favorite.entry.model}`}
                        value={row ? `${row.agent.id}:${row.model.value}` : `favorite:${index}`}
                        agentId={favorite.entry.agentId}
                        iconUrl={favorite.iconUrl}
                        label={favorite.label}
                        fullLabel={favorite.fullLabel}
                        metadata={metadata}
                        isActive={favorite.active}
                        favorite
                        pressed={isKept(favorite)}
                        highlightMode={hlMode}
                        showCmdkSelection={showCmdkSelection}
                        onPick={() => chooseFavorite(favorite)}
                      />
                    );
                  })}
                  {extraRow && (
                    <ModelRowItem
                      value={`${extraRow.agent.id}:${extraRow.model.value}`}
                      row={extraRow}
                      configuration={configurationFor(extraRow, true)}
                      metadata={metadataOf(extraRow, true)}
                      isActive
                      redirects={false}
                      highlightMode={hlMode}
                      showCmdkSelection={showCmdkSelection}
                      onPick={() => pick(extraRow)}
                    />
                  )}
                </>
              )}
            </CommandList>
          ) : unanswered ?? (
            <div className="text-fg2 px-3 py-2 text-xs">
              No connected agents.
            </div>
          )}
        </Command>
        {!searching &&
          canConfigureActive &&
          activeRow &&
          activeConfiguration && (
            <div className="border-border2 border-t">
              <ModelOptions
                row={activeRow}
                configuration={activeConfiguration}
                effortUnset={value?.effort === null}
                onChange={configureActive}
                submenuProps={submenuProps}
              />
            </div>
          )}
        {!searching && awaitedOptions > 0 && (
          <div className="border-border2 border-t">
            <div data-model-options-waiting="" aria-hidden="true" className={MENU_SURFACE_INSET}>
              {[40, 28].slice(0, awaitedOptions).map((width) => (
                <div key={width} className={cn("flex items-center px-2", MODEL_ROW_HEIGHT)}>
                  <SkeletonLine className="h-3" style={{ width }} />
                </div>
              ))}
            </div>
          </div>
        )}
        </div>
        {hasFooter && <div data-model-picker-footer className="text-fg3 flex h-8.5 shrink-0 items-center gap-2 pr-1 text-3xxs leading-4">
          <Button type="button" variant="ghost" size="compact" className="text-fg2 gap-1.5 px-2" onClick={() => { if (!onManageOffered) return openSettings("models"); onOpenChange(false); onManageOffered(); }}>
            <Settings aria-hidden="true" className="size-3.5" />
            Edit
          </Button>
          {keysInARow && <Kbd className="ml-auto gap-0" aria-label={`Control Command ${firstKey} to ${lastKey}: switch favorite`}>{shortcutRange}</Kbd>}
        </div>}
        {footer}
      </PopoverContent>
    </Popover>
    </>
  );
}

type SignInTarget = { agentId: string; model: string; agentName: string; iconUrl: string | null };

/** The in-place sign-in for a signed-out favorite: the agent's logo and name,
 *  then one Sign in button, anchored where the picker opens. */
function SignInCard({
  target,
  anchorRef,
  onSignIn,
  onDismiss,
  onCloseFocus,
}: {
  target: SignInTarget | null;
  anchorRef: RefObject<HTMLButtonElement | null>;
  onSignIn: (target: SignInTarget) => Promise<string | null>;
  onDismiss: () => void;
  onCloseFocus?: () => void;
}) {
  return (
    <Popover open={!!target} onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <PopoverAnchor virtualRef={anchorRef as RefObject<HTMLButtonElement>} />
      {target && (
        <PopoverContent
          side="top"
          align="start"
          sideOffset={6}
          size="sm"
          padding="none"
          data-model-signin-card={target.agentId}
          className="flex flex-col gap-2 p-2.5"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseFocus?.();
          }}
        >
          <SignInCardBody key={`${target.agentId}:${target.model}`} target={target} onSignIn={onSignIn} />
        </PopoverContent>
      )}
    </Popover>
  );
}

/** Mounted only while the card shows, so its sign-in subscription runs then. */
function SignInCardBody({
  target,
  onSignIn,
}: {
  target: SignInTarget;
  onSignIn: (target: SignInTarget) => Promise<string | null>;
}) {
  const { phase } = useBackgroundSignIn(target.agentId);
  const busy = phase === "starting" || phase === "waiting";
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <div className="text-fg1 flex items-center gap-2 text-xs">
        <AgentIcon agentId={target.agentId} iconUrl={target.iconUrl} size={14} className="shrink-0" />
        <span className="min-w-0 truncate">{target.agentName}</span>
      </div>
      {error && <p role="alert" className="text-fg2 text-xs">{error}</p>}
      <Button
        type="button"
        variant="primary"
        className="w-full"
        disabled={busy}
        onClick={() => {
          setError(null);
          void onSignIn(target).then(setError);
        }}
      >
        {phase === "waiting" ? "Waiting for browser sign-in…" : busy ? "Signing in…" : "Sign in"}
      </Button>
    </>
  );
}

function rowSpeedLabel(row: Row, configuration: ModelConfiguration): string {
  if (configuration.speed === "ultrafast" && row.model.supportsUltrafast) return " Ultrafast";
  const fast = rowSupportsFast(row);
  return configuration.fast && fast ? " Fast" : "";
}

/** A row's grey metadata: its effort, then Fast when on. `effortUnset`: a computer that doesn't say how hard its agent starts it. */
function rowMetadata(row: Row, configuration: ModelConfiguration, effortUnset = false): string[] {
  return [
    rowSupportsEffort(row) && !effortUnset ? effortLabel(row.agent.id, configuration.effort) : null,
    rowSpeedLabel(row, configuration).trim() || null,
  ].filter((part): part is string => part !== null);
}

/** A favorite whose agent isn't connected here: its remembered effort. */
function favoriteMetadata(agentId: string, model: string): string[] {
  if (effortLevelsFor(agentId, model, null).length === 0) return [];
  const configuration = resolveModelConfiguration(agentId, model, null);
  return [effortLabel(agentId, configuration.effort), configuration.fast && agentSupportsFast(agentId, model, null) ? "Fast" : null]
    .filter((part): part is string => part !== null);
}

function unavailableReason(row: Row): string {
  if (row.reason) return row.reason;
  if (row.agent.cloud) return cloudFailureMessage(row.agent.cloud);
  return modelBlockedReason(row.agent, row.model) ??
    (isSelectableAgent(row.agent) ? "Unavailable for this account." : "Connect this agent to use this model.");
}

/** One picker row: logo, model, effort in grey, a check on the current one.
 *  Nothing else sits at its right end. */
function ListItem({
  value,
  agentId,
  iconUrl,
  label,
  fullLabel,
  badge,
  metadata,
  isActive,
  disabled = false,
  title,
  favorite = false,
  pressed = false,
  showIcon = true,
  showCheck = true,
  ariaLabel,
  highlightMode,
  showCmdkSelection,
  onPick,
}: {
  value: string;
  agentId: string;
  iconUrl: string | null;
  label: string;
  /** The catalog's own name, shown when the shortened label is cut off. */
  fullLabel?: string;
  badge?: string;
  metadata: string[];
  isActive: boolean;
  disabled?: boolean;
  title?: string;
  favorite?: boolean;
  /** Chosen, and waiting for the agents: it keeps the fill it has under the pointer. */
  pressed?: boolean;
  /** Favorites and the outside-favorites row carry the logo; agent pages and
   *  search rows don't (their agent is the page or the group heading). */
  showIcon?: boolean;
  /** Search results show nothing at their right end. */
  showCheck?: boolean;
  ariaLabel?: string;
  highlightMode: "idle" | "pointer" | "left" | "kb";
  showCmdkSelection: boolean;
  onPick: () => void;
}) {
  const nameRef = useRef<HTMLSpanElement>(null);
  const [nameHint, setNameHint] = useState(false);
  return (
    <CommandItem
      value={value}
      data-model-key={value}
      data-model-favorite={favorite ? "" : undefined}
      data-pressed={pressed ? "" : undefined}
      data-model-unavailable={disabled ? "" : undefined}
      aria-current={isActive ? "true" : undefined}
      disabled={disabled}
      aria-label={ariaLabel ?? `Select ${label}${metadata.length ? ` ${metadata.join(" ")}` : ""}`}
      className={cn(
        "group/mi bg-bg3 hover:bg-bg3-hover focus-within:bg-bg3-hover relative mx-1 gap-2",
        MODEL_ROW_HEIGHT,
        !showCmdkSelection && "data-[selected=true]:bg-bg3",
        showCmdkSelection && highlightMode === "pointer" && "data-[selected=true]:hover:bg-bg3-hover",
        pressed && "bg-bg3-hover data-[selected=true]:bg-bg3-hover",
      )}
      onSelect={onPick}
    >
      {showIcon && <AgentIcon agentId={agentId} iconUrl={iconUrl} size={14} className="shrink-0" />}
      <span className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden" data-model-row-details title={title}>
        <Tooltip
          label={title ? undefined : fullLabel ?? label}
          open={nameHint}
          onOpenChange={(open) => {
            const name = nameRef.current;
            setNameHint(open && !!name && name.scrollWidth > name.clientWidth);
          }}
        >
          <span ref={nameRef} data-model-name className="max-w-full shrink-0 truncate text-xs">{label}</span>
        </Tooltip>
        {badge && <span className="text-fg3 text-2xxs">{badge}</span>}
        {metadata.length > 0 && (
          <span data-model-metadata className="text-fg2 min-w-0 truncate text-xs">
            <ModelMetadata parts={metadata} />
          </span>
        )}
      </span>
      {isActive && showCheck && <Check role="img" aria-label="Selected model" className="text-fg1 size-3.5 shrink-0" />}
    </CommandItem>
  );
}

function ModelRowItem({
  value,
  row,
  configuration,
  metadata,
  isActive,
  redirects,
  showIcon = true,
  showCheck = true,
  highlightMode,
  showCmdkSelection,
  onPick,
}: {
  value: string;
  row: Row;
  configuration: ModelConfiguration;
  metadata: string[];
  isActive: boolean;
  redirects: boolean;
  showIcon?: boolean;
  showCheck?: boolean;
  highlightMode: "idle" | "pointer" | "left" | "kb";
  showCmdkSelection: boolean;
  onPick: () => void;
}) {
  const label = displayModelLabel(row.agent.id, row.model.label);
  return (
    <ListItem
      value={value}
      agentId={row.agent.id}
      iconUrl={row.agent.icon ?? null}
      label={label}
      fullLabel={row.model.label}
      badge={row.model.badge}
      metadata={metadata}
      isActive={isActive}
      disabled={row.unavailable}
      title={row.unavailable ? unavailableReason(row) : undefined}
      showIcon={showIcon}
      showCheck={showCheck}
      ariaLabel={redirects
        ? `Open ${label} in a new chat with ${groupTitle(row.agent, row.family)}`
        : `Select ${label}${rowSpeedLabel(row, configuration)}`}
      highlightMode={highlightMode}
      showCmdkSelection={showCmdkSelection}
      onPick={onPick}
    />
  );
}

/** The remembered context size, else the model's default variant's. */
function activeContext(
  agentId: string,
  model: string,
  option: ModelOption | undefined,
  initialize: InitializeResponse | null,
): { context?: string } {
  const options = modelContextOptions(option);
  if (!options) return {};
  const remembered = rememberedModelContext(agentId, model, initialize);
  const context = remembered && options.options.some((entry) => entry.value === remembered)
    ? remembered : options.defaultValue;
  return context ? { context } : {};
}

type SubmenuProps = (name: string) => { open: boolean; onOpenChange: (open: boolean) => void };

const OPTION_ROW =
  "hover:bg-bg3-hover data-[state=open]:bg-bg3-hover text-fg1 flex w-full items-center gap-2 px-2 text-left text-xs outline-none focus-visible:inset-ring focus-visible:inset-ring-accent";

/** Effort (a submenu, ⇧⌘/ cycles it), Fast (a switch, ⇧⌘E) and Context
 *  (only when the model offers more than one size) for the current model. */
function ModelOptions({
  row,
  configuration,
  effortUnset,
  onChange,
  submenuProps,
}: {
  row: Row;
  configuration: ModelConfiguration;
  /** Nobody chose one, and its computer doesn't say how hard its agent starts it. */
  effortUnset: boolean;
  onChange: (next: Partial<ModelConfiguration>) => void;
  submenuProps: SubmenuProps;
}) {
  const effortKeys = useShortcutText("cycle-model-effort"), fastKeys = useShortcutText("toggle-model-fast");
  const levels = effortLevelsForRow(row);
  const agentId = row.agent.id;
  const model = row.model.value;
  const fast = rowSupportsFast(row);
  const ultrafast = row.family === "codex" && !!row.model.supportsUltrafast;
  const speed = configuration.speed ?? (configuration.fast ? "fast" : "off");
  const contextOptions = modelContextOptions(row.model);
  const contextValue = configuration.context ?? contextOptions?.defaultValue;
  return (
    <div className={MENU_SURFACE_INSET} data-model-options>
      {levels.length > 0 && (
        <DropdownMenu modal={false} {...submenuProps("effort")}>
          <DropdownMenuTrigger
            aria-label={`Effort for ${model}`}
            data-model-effort-trigger
            className={cn(OPTION_ROW, MENU_ITEM_RADIUS, MODEL_ROW_HEIGHT)}
          >
            <span className="min-w-0 flex-1">Effort</span>
            {effortKeys && <Kbd aria-hidden="true" className="gap-0 border-transparent bg-transparent">{effortKeys}</Kbd>}
            <span className="text-fg3">{effortUnset ? "Default" : effortLabel(agentId, configuration.effort)}</span>
            <ChevronRight className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" className="w-36">
            <DropdownMenuRadioGroup aria-label="Effort" value={effortUnset ? "" : configuration.effort ?? ""}
              onValueChange={(level) => onChange({ effort: level as ModelConfiguration["effort"] })}>
              {levels.map((level) => (
                <DropdownMenuRadioItem key={level} value={level}>{effortLabel(agentId, level)}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {ultrafast ? (
        <DropdownMenu modal={false} {...submenuProps("speed")}>
          <DropdownMenuTrigger
            aria-label={`Fast mode for ${model}`}
            data-model-fast-trigger
            className={cn(OPTION_ROW, MENU_ITEM_RADIUS, MODEL_ROW_HEIGHT)}
          >
            <span className="min-w-0 flex-1">Fast</span>
            {fastKeys && <Kbd aria-hidden="true" className="gap-0 border-transparent bg-transparent">{fastKeys}</Kbd>}
            <span className="text-fg3">{speed === "ultrafast" ? "Ultrafast" : speed === "fast" ? "On" : "Off"}</span>
            <ChevronRight className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" className="w-36">
            <DropdownMenuRadioGroup aria-label="Speed" value={speed}
              onValueChange={(next) => onChange({ speed: next as ChatSpeed, fast: next !== "off" })}>
              <DropdownMenuRadioItem value="off">Off</DropdownMenuRadioItem>
              {fast && <DropdownMenuRadioItem value="fast">Fast</DropdownMenuRadioItem>}
              <DropdownMenuRadioItem value="ultrafast">Ultrafast</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : fast && (
        <label className={cn("text-fg1 flex cursor-pointer items-center gap-2 px-2 text-xs", MENU_ITEM_RADIUS, MODEL_ROW_HEIGHT)}>
          <span className="min-w-0 flex-1">Fast</span>
          {fastKeys && <Kbd aria-hidden="true" className="gap-0 border-transparent bg-transparent">{fastKeys}</Kbd>}
          <Switch
            aria-label={`Fast mode for ${model}`}
            data-model-fast-switch
            checked={speed !== "off"}
            onCheckedChange={(checked) => onChange({ fast: checked, speed: checked ? "fast" : "off" })}
          />
        </label>
      )}
      {contextOptions && (
        <DropdownMenu modal={false} {...submenuProps("context")}>
          <DropdownMenuTrigger
            aria-label={`Context size for ${model}`}
            data-model-context-trigger
            className={cn(OPTION_ROW, MENU_ITEM_RADIUS, MODEL_ROW_HEIGHT)}
          >
            <span className="min-w-0 flex-1">Context</span>
            <span className="text-fg3 tabular-nums">
              {contextOptions.options.find((option) => option.value === contextValue)?.label}
            </span>
            <ChevronRight className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="right" align="start" className="w-32">
            <DropdownMenuRadioGroup aria-label="Context size" value={contextValue ?? ""} onValueChange={(context) => onChange({ context })}>
              {contextOptions.options.map((option: ContextSizeOption) => (
                <DropdownMenuRadioItem key={option.value} value={option.value} className="tabular-nums">
                  {option.label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
