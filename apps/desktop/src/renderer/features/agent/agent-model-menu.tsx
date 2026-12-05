import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// ──────────────────────────────────────────────────────────
// AgentModelMenu — the unified agent + model dropdown
// ──────────────────────────────────────────────────────────
//
// One dropdown for both the chat composer and new-workspace dispatcher.
// The opening surface edits the active model's reasoning/Fast configuration,
// then keeps an always-focused search above ONE collapsed selected-model row.
// Typing shows universal results inline. Hovering/focusing the selected row
// opens the full catalog in a collision-aware sidecar, grouped under a brand
// mark + agent title; there is no provider-logo rail. Rows show each exact
// model's remembered effort/Fast state, and one global star matches Settings'
// default identity.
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
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Check, ChevronRight, Star } from "lucide-react";

import { cn } from "../../shared/ui/cn";
import {
  MENU_ITEM_RADIUS,
  MENU_SURFACE_INSET,
} from "../../shared/ui/menu-surface";
import { ModelMetadata } from "./model-metadata";
import { StepSlider } from "../../shared/ui/primitives/step-slider";
import { Button, Tooltip } from "@/renderer/shared/ui/primitives";
import { SkeletonLine } from "@/renderer/shared/ui/primitives/skeleton";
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
  agentFamily,
  agentSupportsEffort,
  agentSupportsFast,
  displayModelLabel,
  effectiveEffort,
  effectiveModelSpeed,
  effortLabel,
  effortLevelsFor,
  modelsForAgent,
  modelCatalogInitialize,
  resolveModelOption,
  type ModelOption,
} from "./model-catalog";
import { effectiveFavoriteModel, getFavoriteModel, useFavoritesVersion } from "./model-favorites";
import {
  rememberModelConfiguration,
  modelForNewChat,
  starFavoriteModel,
} from "./new-chat-defaults";
import {
  rememberedModelContext,
  resolveModelConfiguration,
  useModelPreferencesVersion,
  type ModelConfiguration,
} from "./model-preferences";
import { claimShortcutPriority } from "./shortcut-priority";
import { useSelectedOpenCodeModels } from "./opencode-model-selection";
import { AgentIcon } from "./agent-icon";
import { useAgentsSnapshot } from "./agents-cache";
import { isSelectableAgent } from "./agent-runnable";
import { bedrockSupportsModel } from "@zeros/protocol/claude-bedrock";
import { cloudFailureMessage } from "@zeros/protocol/cloud-v2-relay";
import { modelContextOptions, type ContextSizeOption } from "@zeros/protocol/model-context";
import { useEnabledAgents } from "./enabled-agents";
import { pickDefaultAgent } from "../settings/default-agent";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import type { InitializeResponse } from "../../platform/bridge/agent-events";
import { acpInventoryChoices, advertisedSessionModels, type SelectSessionOption } from "./session-config-options";
import { useAcpModelInventory } from "./use-acp-model-inventory";
import { loadAcpModelInventory } from "./acp-model-inventory-client";
import { useActiveOrganization } from "../team/team-store";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { providerAuthRevision, subscribeProviderAuth } from "../../platform/provider-auth-state";
import { requestProviderSettings } from "../settings/settings-navigation";
import { useWorkspaceStore } from "../../state/workspace-store";

/** A resolved agent + model choice. `model` is always concrete here — a row
 *  IS a model. */
export interface AgentModelSelection {
  agentId: string;
  agentName: string;
  model: string | null;
  modelLabel?: string;
}

/** Catalog groups follow the provider display order. Unknowns follow. */
const familyOrder = (family: string) => isAgentProviderId(family) ? AGENT_PROVIDER_IDS.indexOf(family) : 9;
const familyTitle = (family: string) => isAgentProviderId(family) ? AGENT_PROVIDERS[family].productName : "";
/** Section labels ("Reasoning", "Options", "Model", each agent group) are the
 *  menu label (12px medium fg3); 28px tall so they keep the row rhythm. Every
 *  label and row text starts 12px in: a 4px inset plus 8px row padding. */
const MODEL_SECTION_HEADING = "text-fg3 flex h-7 items-center text-3xxs leading-4 font-medium";
/** The small popover width (240px). */
const MODEL_POPOVER_WIDTH = "w-60 max-w-[calc(100vw-1rem)]";
const MODEL_ROW_ACTION_VISIBILITY =
  "pointer-events-none opacity-0 group-hover/mi:pointer-events-auto group-hover/mi:opacity-100 group-focus-within/mi:pointer-events-auto group-focus-within/mi:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100";
/** The 28px menu row. */
const MODEL_ROW_HEIGHT = "min-h-7 py-1";
const MODEL_ITEM_STACK = "flex flex-col";
const MODEL_COMMAND_ITEM_STACK =
  "[&_[cmdk-list-sizer]]:flex [&_[cmdk-list-sizer]]:flex-col";

interface AgentGroup {
  agent: BridgeRegistryAgent;
  family: string;
  models: ModelOption[];
}

/** One flattened, searchable model row. */
interface Row {
  agent: BridgeRegistryAgent;
  family: string;
  model: ModelOption;
  unavailable?: boolean;
}

function effortLevelsForRow(row: Row) {
  return (
    row.model.effortLevels ??
    effortLevelsFor(row.agent.id, row.model.value, null)
  );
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

export function AgentModelMenu({
  agents: agentsProp,
  agentsPending = false,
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
  children,
}: {
  /** Registry snapshot override (the dispatcher passes its own). When
   *  omitted, the shared agents cache is used (the chat composer). */
  agents?: BridgeRegistryAgent[] | null;
  /** The workspace's registry has not answered yet (a cloud workspace still waking). */
  agentsPending?: boolean;
  organizationLocal?: boolean;
  /** Live capability snapshot for the active chat's agent. Other agent groups
   *  have no active session here and intentionally use the curated fallback. */
  initialize?: InitializeResponse | null;
  /** The current agent + model (drives the collapsed selected row + ✓).
   *  `model: null` resolves to the agent's effective favorite. */
  value: {
    agentId: string | null;
    model: string | null;
    effort: ModelConfiguration["effort"];
    fast: boolean;
    speed?: ChatSpeed;
  } | null;
  onSelect: (next: AgentModelSelection) => void;
  /** Applies an inline configuration change to the selected chat/dispatcher. */
  onConfigure: (configuration: ModelConfiguration) => void;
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
  /** The trigger element (rendered via PopoverTrigger asChild). */
  children: React.ReactNode;
}) {
  const snapshot = useAgentsSnapshot();
  const { isEnabled } = useEnabledAgents();
  const registry: BridgeRegistryAgent[] | null = agentsProp !== undefined ? agentsProp : snapshot;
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
  const owner = organization && !organization.isPersonal ? organization.id : "personal";
  const discoveryScope = JSON.stringify([owner, discoveryCwd]);
  const [discoveryTarget, setDiscoveryTarget] = useState<{ scope: string; agentId: string } | null>(null);
  const inventoryAgent = discoveryAgents.find(agent => agent.id === (discoveryTarget?.scope === discoveryScope
    ? discoveryTarget.agentId : value?.agentId));
  const inventoryAgentId = inventoryAgent?.id ?? null;
  const selectedInventoryIds = inventoryAgentId ? selectedModelsByAgent?.get(inventoryAgentId) : undefined;
  const { models: inventoryModels, selectedModelIds, error: inventoryError, loading: inventoryLoading, retry: retryInventory } = useAcpModelInventory({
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
  const defaultModel = defaultOption?.value ?? defaultValue;

  const rowUnavailable = useCallback((agent: BridgeRegistryAgent, model: ModelOption) =>
    !isEnabled(agent.id, agent.beta) || !isSelectableAgent(agent) || model.selectable === false ||
      (!!agent.bedrockRegion && !bedrockSupportsModel(model.value)), [isEnabled]);

  // Only confirmed connections supply selectable models. The chat's persisted
  // identity stays on the trigger while its provider needs configuration.
  const groups = useMemo<AgentGroup[]>(() => {
    const fromRegistry = (registry ?? [])
      .filter((a) => isEnabled(a.id, a.beta) && isSelectableAgent(a))
      .map((agent) => {
        const catalog = modelCatalogInitialize(agent.id, value?.agentId, initialize);
        const ownedModels = agent.id === inventoryAgentId ? inventoryModels : undefined;
        const managedHere = discoveryAvailable && agent.managedAcp;
        const confirmedIds = (managedHere ? selectedModelsByAgent?.get(agent.id) : undefined) ??
          (ownedModels ? selectedModelIds : catalog?._meta?.selectedModelIds);
        const models = liveModel && agent.id === value?.agentId
          ? advertisedSessionModels(liveModel, confirmedIds)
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
  }, [organizationLocal, registry, isEnabled, value?.agentId, value?.model, initialize, hasSavedDefault, defaultAgent, defaultFamily, defaultOption,
    liveModel, inventoryAgentId, inventoryModels, selectedModelIds, selectedModelsByAgent, selectedOpenCodeModels, discoveryAvailable]);

  const currentManaged = discoveryAgents.some(agent => agent.id === value?.agentId);
  const displayedSelection = selectedInventoryIds ?? selectedModelIds;
  const missingSelectedModels = !!inventoryModels && !!displayedSelection && !inventoryModels.some(model =>
    model.selectable !== false && displayedSelection.includes(model.value));
  const inventoryUnavailable = inventoryError || inventoryModels?.length === 0 || missingSelectedModels;
  const currentFamily = agentFamily(value?.agentId ?? null) || (liveModel || currentManaged ? value?.agentId ?? "" : "");

  // Search resets on every outer open. The unfiltered catalog is a nested,
  // hover/focus-open sidecar; it resets closed so the main surface always
  // starts in the requested selected-only state.
  const [search, setSearch] = useState("");
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [editingModelKey, setEditingModelKeyState] = useState<string | null>(
    null,
  );
  const editingModelKeyRef = useRef<string | null>(null);
  const setEditingModelKey = useCallback((key: string | null) => {
    editingModelKeyRef.current = key;
    setEditingModelKeyState(key);
  }, []);
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setCatalogOpen(false);
    setEditingModelKey(null);
  }, [open, setEditingModelKey]);

  // True while the query is non-empty — universal inline results replace the
  // collapsed selected row and close the unfiltered sidecar.
  const searching = search.trim().length > 0;
  useEffect(() => {
    if (searching) {
      setEditingModelKey(null);
      setCatalogOpen(false);
    }
  }, [searching, setEditingModelKey]);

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
    if (!searching) return [];
    const q = search.trim().toLowerCase();
    return groups
      .flatMap((g) =>
        g.models.map((model) => ({
          agent: g.agent,
          family: g.family,
          model,
          unavailable: rowUnavailable(g.agent, model),
        })),
      )
      .filter(
        (r) =>
          r.model.label.toLowerCase().includes(q) ||
          r.model.value.toLowerCase().includes(q) ||
          agentTitle(r.agent, r.family).toLowerCase().includes(q),
      );
  }, [groups, search, searching, rowUnavailable]);

  // The row carrying the ✓: the current agent's current model (null model ⇒
  // its effective favorite, matching what the trigger pill displays).
  const activeModel =
    value?.model ??
    (value?.agentId ? effectiveFavoriteModel(value.agentId) : null);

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
      unavailable: rowUnavailable(group.agent, model),
    };
  })();

  // The editor shows what this exact model will actually run: `effectiveEffort`
  // is the same clamp the composer pill's label and the spawn env apply, so a
  // stored tier the current ladder no longer advertises reads identically in
  // all three places instead of "Ultracode" on the pill and "Max" in here.
  const activeSpeed = value?.agentId
    ? effectiveModelSpeed(value.agentId, activeModel, initialize, value.speed, value.fast)
    : "off";
  const activeConfiguration: ModelConfiguration | null =
    value?.agentId && activeModel
      ? {
          effort: effectiveEffort(
            value.agentId,
            activeModel,
            value.effort,
            initialize,
          ),
          speed: activeSpeed,
          fast: activeSpeed !== "off",
          ...activeContext(value.agentId, activeModel, activeRow?.model, initialize),
        }
      : null;
  const canConfigureActive =
    !liveModel &&
    !currentManaged &&
    !!value?.agentId &&
    !!activeModel &&
    !activeRow?.unavailable &&
    (agentSupportsEffort(value.agentId, activeModel, initialize) ||
      agentSupportsFast(value.agentId, activeModel, initialize) || !!activeRow?.model.supportsUltrafast ||
      !!modelContextOptions(activeRow?.model));

  const configureActive = (next: Partial<ModelConfiguration>) => {
    if (!value?.agentId || !activeModel || !activeConfiguration) return;
    const speed = next.speed ?? activeSpeed;
    const configuration = { ...activeConfiguration, ...next, speed, fast: speed !== "off" };
    rememberModelConfiguration(value.agentId, activeModel, next);
    onConfigure(configuration);
  };

  const returnFocusOnCloseRef = useRef(false);
  const pick = (row: Row) => {
    if (row.unavailable) return;
    setEditingModelKey(null);
    setCatalogOpen(false);
    onSelect({
      agentId: row.agent.id,
      agentName: agentTitle(row.agent, row.family),
      model: row.model.value,
      ...(row.agent.managedAcp ? { modelLabel: row.model.label } : {}),
    });
    returnFocusOnCloseRef.current = true;
    onOpenChange(false);
  };

  // The menu no longer owns provider-switch arrows, but it still claims global
  // shortcut priority while open so bare digits type into search instead of
  // toggling a background question card.
  const contentRef = useRef<HTMLDivElement | null>(null);
  const catalogTriggerRef = useRef<HTMLButtonElement | null>(null);
  const catalogContentRef = useRef<HTMLDivElement | null>(null);
  const catalogCloseTimerRef = useRef<number | null>(null);
  const favorite = (row: Row) => {
    starFavoriteModel(row.agent.id, row.model.value);
    // A nested model editor legitimately owns focus while open. Once the user
    // favorites a row, restore the menu's type-immediately invariant instead
    // of leaving focus on that editor's trigger (or the favorite itself).
    contentRef.current
      ?.querySelector<HTMLInputElement>("[cmdk-input]")
      ?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!open) return;
    return claimShortcutPriority();
  }, [open]);

  const cancelCatalogClose = () => {
    if (catalogCloseTimerRef.current === null) return;
    window.clearTimeout(catalogCloseTimerRef.current);
    catalogCloseTimerRef.current = null;
  };
  const scheduleCatalogClose = () => {
    cancelCatalogClose();
    catalogCloseTimerRef.current = window.setTimeout(() => {
      catalogCloseTimerRef.current = null;
      const focused = document.activeElement;
      if (
        editingModelKeyRef.current !== null ||
        (focused && catalogTriggerRef.current?.contains(focused)) ||
        (focused && catalogContentRef.current?.contains(focused))
      ) {
        return;
      }
      setEditingModelKey(null);
      setCatalogOpen(false);
    }, 140);
  };
  useEffect(
    () => () => {
      if (catalogCloseTimerRef.current !== null) {
        window.clearTimeout(catalogCloseTimerRef.current);
      }
    },
    [],
  );

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        if (nextOpen) returnFocusOnCloseRef.current = false;
        if (!nextOpen) {
          cancelCatalogClose();
          setEditingModelKey(null);
          setCatalogOpen(false);
        }
        onOpenChange(nextOpen);
      }}
    >
      <Tooltip label={triggerTooltip} disabled={open}>
        <PopoverTrigger asChild>{children}</PopoverTrigger>
      </Tooltip>
      <PopoverContent
        ref={contentRef}
        side="top"
        align="start"
        sideOffset={6}
        className={cn(
          "max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-0",
          MODEL_POPOVER_WIDTH,
        )}
        // Configuration now precedes the input in DOM order, so Radix would
        // otherwise focus the first reasoning radio. Keep the selector's
        // established type-immediately behavior explicitly.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          contentRef.current
            ?.querySelector<HTMLInputElement>("[cmdk-input]")
            ?.focus();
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
        {/* Active-model configuration stays inline. The Model section below is
            collapsed until search or selected-row hover/focus asks for more. */}
        {canConfigureActive &&
          value?.agentId &&
          activeModel &&
          activeRow &&
          activeConfiguration && (
            <ModelConfigurationEditor
              row={activeRow}
              configuration={activeConfiguration}
              onChange={configureActive}
            />
          )}
        <Command
          shouldFilter={false}
          className={cn(
            "h-auto min-w-0 rounded-none bg-transparent",
            canConfigureActive && "border-border2 border-t",
          )}
          defaultValue={
            value?.agentId && activeModel
              ? `${value.agentId}:${activeModel}`
              : undefined
          }
          onKeyDown={(e) => {
            if (/^Arrow(Down|Up)$|^(Home|End)$/.test(e.key)) {
              setHlMode("kb");
            }
          }}
        >
          <div
            data-model-section-heading="model"
            className={cn(MODEL_SECTION_HEADING, "px-3")}
          >
            Model
          </div>
          <CommandInput
            value={search}
            onValueChange={setSearch}
            placeholder="Search models…"
          />
          {searching ? (
            <CommandList
              className={cn("max-h-[220px] py-1", MODEL_COMMAND_ITEM_STACK)}
              onPointerEnter={() => setHlMode("pointer")}
              onPointerLeave={() => setHlMode("left")}
              onPointerMove={() => {
                if (hlMode === "kb") setHlMode("pointer");
              }}
            >
              <CommandEmpty>No models found.</CommandEmpty>
              {rows.map((row) => {
                const isActive =
                  currentFamily === row.family &&
                  activeModel === row.model.value;
                const isFavorite =
                  defaultFamily === row.family &&
                  defaultModel === row.model.value;
                const configuration =
                  isActive && activeConfiguration
                    ? activeConfiguration
                    : resolveModelConfiguration(
                        row.agent.id,
                        row.model.value,
                        modelCatalogInitialize(row.agent.id, value?.agentId, initialize),
                      );
                const key = `${row.agent.id}:${row.model.value}`;
                return (
                  <SearchModelRow
                    key={key}
                    row={row}
                    configuration={configuration}
                    isActive={isActive}
                    isFavorite={isFavorite}
                    editorOpen={editingModelKey === key}
                    redirects={
                      redirectCrossAgent && row.family !== currentFamily
                    }
                    highlightMode={hlMode}
                    showCmdkSelection={showCmdkSelection}
                    onPick={() => pick(row)}
                    onEditorOpenChange={(nextOpen) =>
                      setEditingModelKey(nextOpen ? key : null)
                    }
                    onEditorPointerEnter={cancelCatalogClose}
                    onEditorPointerLeave={scheduleCatalogClose}
                    onFavorite={() => favorite(row)}
                  />
                );
              })}
            </CommandList>
          ) : groups.length > 0 ? (
            <Popover
              open={catalogOpen}
              onOpenChange={(nextOpen) => {
                if (!nextOpen) setEditingModelKey(null);
                setCatalogOpen(nextOpen);
              }}
            >
              <PopoverTrigger asChild>
                <button
                  ref={catalogTriggerRef}
                  type="button"
                  data-testid="selected-model-browser"
                  aria-label={
                    activeRow
                      ? `Browse models; selected ${displayModelLabel(activeRow.agent.id, activeRow.model.label)}`
                      : "Browse models"
                  }
                  aria-expanded={catalogOpen}
                  className={cn(
                    "hover:bg-bg3-hover focus-visible:bg-bg3-hover text-fg1 mx-1 my-1 flex w-[calc(100%_-_0.5rem)] items-center gap-2 px-2 text-left outline-none",
                    MENU_ITEM_RADIUS,
                    MODEL_ROW_HEIGHT,
                  )}
                  onPointerEnter={() => {
                    cancelCatalogClose();
                    setCatalogOpen(true);
                  }}
                  onPointerLeave={scheduleCatalogClose}
                  onFocus={() => setCatalogOpen(true)}
                  onMouseDown={(event) => {
                    // Pointer hover/click must not steal the always-on search
                    // caret; keyboard Tab can still focus this button.
                    event.preventDefault();
                  }}
                  onClick={(event) => {
                    // Radix's trigger normally toggles on click. The catalog
                    // is already open by pointer-enter, so suppress that
                    // composed toggle instead of closing it under the click.
                    event.preventDefault();
                    setCatalogOpen(true);
                  }}
                >
                  {activeRow && activeConfiguration ? (
                    <ModelRowDetails
                      row={activeRow}
                      configuration={activeConfiguration}
                      className="flex-1"
                      isFavorite={
                        defaultFamily === activeRow.family &&
                        defaultModel === activeRow.model.value
                      }
                    />
                  ) : (
                    <span className="flex-1 text-xs">Choose a model</span>
                  )}
                  <ChevronRight className="text-fg2 size-4 shrink-0" />
                </button>
              </PopoverTrigger>
              <PopoverContent
                ref={catalogContentRef}
                data-testid="model-catalog-sidecar"
                side="right"
                align="end"
                sideOffset={6}
                collisionPadding={8}
                className={cn(
                  "max-h-[var(--radix-popover-content-available-height)] overflow-y-auto",
                  MENU_SURFACE_INSET,
                  MODEL_POPOVER_WIDTH,
                )}
                onOpenAutoFocus={(event) => event.preventDefault()}
                onCloseAutoFocus={(event) => event.preventDefault()}
                onFocusOutside={(event) => {
                  // Favoriting after editing restores the parent search caret.
                  // It belongs to this model browser; that focus handoff must
                  // not dismiss the catalog. Pointer-outside still dismisses.
                  if (
                    event.target ===
                    contentRef.current?.querySelector("[cmdk-input]")
                  ) {
                    event.preventDefault();
                  }
                }}
                onPointerEnter={cancelCatalogClose}
                onPointerLeave={scheduleCatalogClose}
              >
                {groups.length > 0 ? (
                  groups.map((group, groupIndex) => (
                    <section
                      key={group.agent.id}
                      role="group"
                      aria-label={groupTitle(group.agent, group.family)}
                      // 2px below the last row so a hovered/selected row's
                      // filled background never sits flush against the next
                      // group's separator.
                      className={cn(
                        "pb-0.5",
                        groupIndex > 0 && "border-border2 border-t",
                      )}
                    >
                      <div
                        data-model-section-heading="agent"
                        className={cn(MODEL_SECTION_HEADING, "gap-1.5 px-2")}
                      >
                        {/* Provider mark in its documented brand color, as in
                            Settings → Models, so groups are identifiable
                            before the title is read. */}
                        <AgentIcon
                          agentId={group.agent.id}
                          iconUrl={group.agent.icon ?? null}
                          size={14}
                          className="shrink-0"
                        />
                        {/* The mark inlines its own <title> ("Cursor"), so the
                            visible title carries a hook rather than leaving
                            tests to match ambiguous text. */}
                        <span data-model-section-title>
                          {groupTitle(group.agent, group.family)}
                        </span>
                      </div>
                      <div className={MODEL_ITEM_STACK}>
                        {group.models.map((model, index) => {
                          const row = {
                            agent: group.agent,
                            family: group.family,
                            model,
                            unavailable: rowUnavailable(group.agent, model),
                          };
                          const isActive =
                            currentFamily === row.family &&
                            activeModel === row.model.value;
                          const isFavorite =
                            defaultFamily === row.family &&
                            defaultModel === row.model.value;
                          const configuration =
                            isActive && activeConfiguration
                              ? activeConfiguration
                              : resolveModelConfiguration(
                                  row.agent.id,
                                  row.model.value,
                                  modelCatalogInitialize(row.agent.id, value?.agentId, initialize),
                                );
                          const key = `${row.agent.id}:${row.model.value}`;
                          return (
                            <Fragment key={key}>
                              {group.family === "codex" && model.liveRequired && !group.models[index - 1]?.liveRequired && (
                                <div className={cn(MODEL_SECTION_HEADING, "px-2")}>Cyber</div>
                              )}
                              <CatalogModelRow
                                row={row}
                                configuration={configuration}
                                isActive={isActive}
                                isFavorite={isFavorite}
                                editorOpen={editingModelKey === key}
                                redirects={
                                  redirectCrossAgent &&
                                  row.family !== currentFamily
                                }
                                onPick={() => pick(row)}
                                onEditorOpenChange={(nextOpen) =>
                                  setEditingModelKey(nextOpen ? key : null)
                                }
                                onEditorPointerEnter={cancelCatalogClose}
                                onEditorPointerLeave={scheduleCatalogClose}
                                onFavorite={() => favorite(row)}
                              />
                            </Fragment>
                          );
                        })}
                      </div>
                    </section>
                  ))
                ) : (
                  <div className="text-fg2 px-3 py-4 text-center text-xs">
                    No models found.
                  </div>
                )}
              </PopoverContent>
            </Popover>
          ) : discoveryAgents.length > 0 ? null : agentsPending ? (
            <div role="status" className="text-fg2 px-3 pb-3 text-xs">
              Agents appear when the workspace is ready.
            </div>
          ) : (
            <div className="text-fg2 px-3 pb-3 text-xs">
              No connected agents.
            </div>
          )}
        </Command>
        {discoveryAgents.length > 0 && (
          <div role="group" aria-label="Provider models" className="flex flex-wrap items-center gap-1 px-2 py-1">
            {discoveryAgents.map(agent => (
              <Button key={agent.id} type="button" variant="ghost" size="compact" aria-pressed={agent.id === inventoryAgentId}
                onClick={() => { setDiscoveryTarget({ scope: discoveryScope, agentId: agent.id }); setCatalogOpen(false); }}>
                {agent.name}
              </Button>
            ))}
          </div>
        )}
        {inventoryAgent && (inventoryUnavailable || inventoryLoading && !inventoryModels) && (
          <div className="flex min-h-7 flex-wrap items-center gap-1 px-3 text-xs text-fg2" aria-busy={inventoryLoading && !inventoryModels || undefined}>
            {inventoryUnavailable ? <>
              <span role="status">{missingSelectedModels ? "No selected models" : "Models unavailable"}</span>
              {inventoryError && <Button type="button" size="compact" variant="ghost" onClick={() => void retryInventory()}>Retry</Button>}
              <Button type="button" size="compact" variant="ghost" onClick={() => {
                requestProviderSettings(inventoryAgent.id);
                useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
                onOpenChange(false);
              }}>Settings</Button>
            </> : <SkeletonLine className="h-3 w-24" />}
          </div>
        )}
        {footer}
      </PopoverContent>
    </Popover>
  );
}

function rowSpeedLabel(row: Row, configuration: ModelConfiguration): string {
  if (configuration.speed === "ultrafast" && row.model.supportsUltrafast) return " Ultrafast";
  const fast = rowSupportsFast(row);
  return configuration.fast && fast ? " Fast" : "";
}

function ModelRowDetails({
  row,
  configuration,
  isFavorite = false,
  className,
}: {
  row: Row;
  configuration: ModelConfiguration;
  isFavorite?: boolean;
  className?: string;
}) {
  const showsEffort = rowSupportsEffort(row);
  const metadata = [
    showsEffort ? effortLabel(row.agent.id, configuration.effort) : null,
    rowSpeedLabel(row, configuration).trim() || null,
  ].filter((part): part is string => part !== null);
  return (
    <span
      className={cn("flex min-w-0 items-center gap-1.5 overflow-hidden", className)}
      data-model-row-details
      // The menu carries no description text; a disabled row's reason is its hover title.
      title={row.unavailable ? unavailableReason(row) : undefined}
    >
      <span data-model-name className="max-w-full shrink-0 truncate text-xs">
        {displayModelLabel(row.agent.id, row.model.label)}
      </span>
      {row.model.badge && <span className="text-fg3 text-2xxs">{row.model.badge}</span>}
      {metadata.length > 0 && (
        <span
          data-model-metadata
          className="text-fg2 min-w-0 truncate text-xs opacity-80"
        >
          <ModelMetadata parts={metadata} />
        </span>
      )}
      {isFavorite && (
        <Star
          data-default-model-indicator
          role="img"
          aria-label="Default model"
          className="text-fg2 size-3.5 shrink-0 fill-current"
        />
      )}
    </span>
  );
}

function unavailableReason(row: Row): string {
  if (row.agent.cloud) return cloudFailureMessage(row.agent.cloud);
  if (row.agent.bedrockRegion && !bedrockSupportsModel(row.model.value)) return "Unavailable on Amazon Bedrock.";
  return isSelectableAgent(row.agent) ? "Unavailable for this account." : "Connect this agent to use this model.";
}

function FavoriteModelButton({
  row,
  isFavorite,
  onFavorite,
}: {
  row: Row;
  isFavorite: boolean;
  onFavorite: () => void;
}) {
  const label = displayModelLabel(row.agent.id, row.model.label);
  return (
    <button
      type="button"
      data-model-favorite-action
      data-default-model-indicator={isFavorite ? "" : undefined}
      aria-label={
        isFavorite ? `${label} is the default model` : `Set ${label} as default`
      }
      aria-pressed={isFavorite}
      className={cn(
        "text-fg2 hover:text-fg1 focus-visible:text-fg1 relative z-10 ml-1 flex size-5 shrink-0 items-center justify-center rounded-sm outline-none",
        !isFavorite && MODEL_ROW_ACTION_VISIBILITY,
      )}
      onPointerDown={(event) => {
        // Favoriting is metadata-only. Preserve the always-focused search and
        // keep cmdk/the catalog row from treating this as a model selection.
        event.preventDefault();
        event.stopPropagation();
      }}
      onMouseDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onFavorite();
      }}
    >
      <Star
        className={cn("size-3.5", isFavorite && "fill-current")}
        aria-hidden="true"
      />
    </button>
  );
}

function modelCanBeConfigured(row: Row): boolean {
  return rowSupportsEffort(row) || rowSupportsFast(row) || !!row.model.supportsUltrafast || !!modelContextOptions(row.model);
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

function SelectedModelTick() {
  return (
    <span
      role="img"
      aria-label="Selected model"
      data-model-row-end-action
      className="text-fg1 absolute right-2 z-10 flex size-4 shrink-0 items-center justify-center"
    >
      <Check className="size-3.5" aria-hidden="true" />
    </span>
  );
}

function ModelConfigurationPopover({
  row,
  configuration,
  open,
  onOpenChange,
  onPointerEnter,
  onPointerLeave,
}: {
  row: Row;
  configuration: ModelConfiguration;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
}) {
  const label = displayModelLabel(row.agent.id, row.model.label);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Edit settings for ${label}`}
          data-model-row-end-action
          className={cn(
            "text-fg2 hover:text-fg1 focus-visible:text-fg1 mr-1 flex h-5 shrink-0 items-center justify-center rounded-sm px-1.5 text-3xxs outline-none",
            MODEL_ROW_ACTION_VISIBILITY,
          )}
          onPointerDown={(event) => {
            event.stopPropagation();
          }}
          onMouseDown={(event) => {
            event.stopPropagation();
          }}
          onClick={(event) => {
            // In search mode this button lives inside a cmdk item. Keep its
            // click from selecting the model; the nested Popover trigger still
            // receives the same-element composed event and opens normally.
            event.stopPropagation();
          }}
        >
          Edit
        </button>
      </PopoverTrigger>
      <PopoverContent
        data-testid="model-configuration-popover"
        aria-label={`Model settings for ${label}`}
        side="right"
        align="start"
        sideOffset={6}
        collisionPadding={8}
        className={cn(
          "max-h-[var(--radix-popover-content-available-height)] overflow-y-auto p-0",
          MODEL_POPOVER_WIDTH,
        )}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        <ModelConfigurationEditor
          row={row}
          configuration={configuration}
          onChange={(next) =>
            rememberModelConfiguration(row.agent.id, row.model.value, next)
          }
        />
      </PopoverContent>
    </Popover>
  );
}

function ModelRowActions({
  row,
  configuration,
  isActive,
  isFavorite,
  favoritePlacement,
  editorOpen,
  onEditorOpenChange,
  onEditorPointerEnter,
  onEditorPointerLeave,
  onFavorite,
}: {
  row: Row;
  configuration: ModelConfiguration;
  isActive: boolean;
  isFavorite: boolean;
  favoritePlacement: FavoritePlacement;
  editorOpen: boolean;
  onEditorOpenChange: (open: boolean) => void;
  onEditorPointerEnter: () => void;
  onEditorPointerLeave: () => void;
  onFavorite: () => void;
}) {
  return (
    <div
      data-model-row-actions
      className={cn(
        "absolute inset-y-0 z-20 flex items-center bg-transparent pl-1",
        isActive ? "right-7" : "right-1",
        favoritePlacement === "overlay" &&
          (isFavorite
            ? "bg-inherit"
            : "group-focus-within/mi:bg-inherit group-hover/mi:bg-inherit"),
      )}
    >
      {favoritePlacement === "overlay" && !(row.family === "codex" && row.model.liveRequired) && (
        <FavoriteModelButton
          row={row}
          isFavorite={isFavorite}
          onFavorite={onFavorite}
        />
      )}
      {!isActive && modelCanBeConfigured(row) && (
        <ModelConfigurationPopover
          row={row}
          configuration={configuration}
          open={editorOpen}
          onOpenChange={onEditorOpenChange}
          onPointerEnter={onEditorPointerEnter}
          onPointerLeave={onEditorPointerLeave}
        />
      )}
    </div>
  );
}

type FavoritePlacement = "inline" | "overlay";

/**
 * Keep the favorite beside the complete model phrase whenever that phrase,
 * the star, and the right-edge action all fit. A long phrase gets the full
 * resting width instead; only its hover/focus actions overlay the tail.
 *
 * Placement is derived from geometry, never hover state, so moving across
 * rows cannot reflow labels or leave a fading background behind. Each open
 * picker contains only the bounded catalog/search result set, making one
 * ResizeObserver per rendered row both deterministic and inexpensive.
 */
function useFavoritePlacement(measureKey: string) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [placement, setPlacement] = useState<FavoritePlacement>("inline");

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;

    const update = () => {
      const details = row.querySelector<HTMLElement>(
        "[data-model-row-details]",
      );
      const name = row.querySelector<HTMLElement>("[data-model-name]");
      const metadata = row.querySelector<HTMLElement>("[data-model-metadata]");
      const favorite = row.querySelector<HTMLElement>(
        "[data-model-favorite-action]",
      );
      if (!details || !name || !favorite) return;

      const rowBox = row.getBoundingClientRect();
      const nameBox = name.getBoundingClientRect();
      const endAction = row.querySelector<HTMLElement>(
        "[data-model-row-end-action]",
      );
      const rowPaddingRight = Number.parseFloat(
        window.getComputedStyle(row).paddingRight,
      );
      const endX = endAction
        ? endAction.getBoundingClientRect().left
        : rowBox.right - Math.max(4, rowPaddingRight || 0);
      const available = Math.max(0, endX - nameBox.left);
      const detailsStyle = window.getComputedStyle(details);
      const parsedGap = Number.parseFloat(
        detailsStyle.columnGap || detailsStyle.gap,
      );
      const phraseWidth =
        name.scrollWidth +
        (metadata
          ? (Number.isFinite(parsedGap) ? parsedGap : 0) + metadata.scrollWidth
          : 0);
      // 4px between phrase/star, plus another 4px before a right-edge action.
      const required =
        phraseWidth +
        4 +
        favorite.getBoundingClientRect().width +
        (endAction ? 4 : 0);
      const next: FavoritePlacement =
        required <= available + 0.5 ? "inline" : "overlay";
      setPlacement((current) => (current === next ? current : next));
    };

    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(row);
    const name = row.querySelector<HTMLElement>("[data-model-name]");
    const metadata = row.querySelector<HTMLElement>("[data-model-metadata]");
    if (name) observer.observe(name);
    if (metadata) observer.observe(metadata);
    let disposed = false;
    void document.fonts?.ready.then(() => {
      if (!disposed) update();
    });
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [measureKey]);

  return { placement, rowRef };
}

function SearchModelRow({
  row,
  configuration,
  isActive,
  isFavorite,
  editorOpen,
  redirects,
  highlightMode,
  showCmdkSelection,
  onPick,
  onEditorOpenChange,
  onEditorPointerEnter,
  onEditorPointerLeave,
  onFavorite,
}: {
  row: Row;
  configuration: ModelConfiguration;
  isActive: boolean;
  isFavorite: boolean;
  editorOpen: boolean;
  redirects: boolean;
  highlightMode: "idle" | "pointer" | "left" | "kb";
  showCmdkSelection: boolean;
  onPick: () => void;
  onEditorOpenChange: (open: boolean) => void;
  onEditorPointerEnter: () => void;
  onEditorPointerLeave: () => void;
  onFavorite: () => void;
}) {
  const { placement, rowRef } = useFavoritePlacement(
    `${row.agent.id}:${row.model.value}:${configuration.effort}:${configuration.fast}:${isActive}`,
  );
  return (
    <CommandItem
      ref={rowRef}
      value={`${row.agent.id}:${row.model.value}`}
      data-favorite-placement={placement}
      data-model-value={row.model.value}
      data-model-unavailable={row.unavailable ? "" : undefined}
      disabled={row.unavailable}
      aria-label={
        redirects
          ? `Open ${displayModelLabel(row.agent.id, row.model.label)} in a new chat with ${groupTitle(row.agent, row.family)}`
          : `Select ${displayModelLabel(row.agent.id, row.model.label)}${rowSpeedLabel(row, configuration)}`
      }
      className={cn(
        "group/mi bg-bg3 hover:bg-bg3-hover focus-within:bg-bg3-hover mx-1 gap-0",
        MODEL_ROW_HEIGHT,
        !showCmdkSelection && "data-[selected=true]:bg-bg3",
        showCmdkSelection &&
          highlightMode === "pointer" &&
          "data-[selected=true]:hover:bg-bg3-hover",
      )}
      onSelect={onPick}
    >
      <ModelRowDetails
        row={row}
        configuration={configuration}
        isFavorite={row.unavailable && isFavorite}
        className={cn(
          placement === "inline" ? "flex-initial" : "flex-1",
          isActive && placement === "overlay" && "pr-7",
        )}
      />
      {!row.unavailable && placement === "inline" && !(row.family === "codex" && row.model.liveRequired) && (
        <FavoriteModelButton
          row={row}
          isFavorite={isFavorite}
          onFavorite={onFavorite}
        />
      )}
      {placement === "inline" && (
        <span className="min-w-0 flex-1" aria-hidden="true" />
      )}
      {!row.unavailable && <ModelRowActions
        row={row}
        configuration={configuration}
        isActive={isActive}
        isFavorite={isFavorite}
        favoritePlacement={placement}
        editorOpen={editorOpen}
        onEditorOpenChange={onEditorOpenChange}
        onEditorPointerEnter={onEditorPointerEnter}
        onEditorPointerLeave={onEditorPointerLeave}
        onFavorite={onFavorite}
      />}
      {isActive && <SelectedModelTick />}
    </CommandItem>
  );
}

function CatalogModelRow({
  row,
  configuration,
  isActive,
  isFavorite,
  editorOpen,
  redirects,
  onPick,
  onEditorOpenChange,
  onEditorPointerEnter,
  onEditorPointerLeave,
  onFavorite,
}: {
  row: Row;
  configuration: ModelConfiguration;
  isActive: boolean;
  isFavorite: boolean;
  editorOpen: boolean;
  redirects: boolean;
  onPick: () => void;
  onEditorOpenChange: (open: boolean) => void;
  onEditorPointerEnter: () => void;
  onEditorPointerLeave: () => void;
  onFavorite: () => void;
}) {
  const { placement, rowRef } = useFavoritePlacement(
    `${row.agent.id}:${row.model.value}:${configuration.effort}:${configuration.fast}:${isActive}`,
  );
  return (
    <div
      ref={rowRef}
      data-model-catalog-item
      data-model-value={row.model.value}
      data-model-unavailable={row.unavailable ? "" : undefined}
      aria-disabled={row.unavailable || undefined}
      data-favorite-placement={placement}
      className={cn(
        "group/mi bg-bg3 hover:bg-bg3-hover focus-within:bg-bg3-hover relative flex items-center",
        MENU_ITEM_RADIUS,
        MODEL_ROW_HEIGHT,
      )}
    >
      <button
        type="button"
        disabled={row.unavailable}
        aria-label={
          redirects
            ? `Open ${displayModelLabel(row.agent.id, row.model.label)} in a new chat with ${groupTitle(row.agent, row.family)}`
            : `Select ${displayModelLabel(row.agent.id, row.model.label)}${rowSpeedLabel(row, configuration)}`
        }
        className="absolute inset-0 z-0 rounded-sm text-left outline-none"
        onClick={onPick}
      />
      <ModelRowDetails
        row={row}
        configuration={configuration}
        isFavorite={row.unavailable && isFavorite}
        className={cn(
          "pointer-events-none relative z-10 pl-2",
          placement === "inline" ? "flex-initial" : "flex-1",
          isActive && placement === "overlay" && "pr-7",
        )}
      />
      {!row.unavailable && placement === "inline" && !(row.family === "codex" && row.model.liveRequired) && (
        <FavoriteModelButton
          row={row}
          isFavorite={isFavorite}
          onFavorite={onFavorite}
        />
      )}
      {placement === "inline" && (
        <span
          className="pointer-events-none min-w-0 flex-1"
          aria-hidden="true"
        />
      )}
      {!row.unavailable && <ModelRowActions
        row={row}
        configuration={configuration}
        isActive={isActive}
        isFavorite={isFavorite}
        favoritePlacement={placement}
        editorOpen={editorOpen}
        onEditorOpenChange={onEditorOpenChange}
        onEditorPointerEnter={onEditorPointerEnter}
        onEditorPointerLeave={onEditorPointerLeave}
        onFavorite={onFavorite}
      />}
      {isActive && <SelectedModelTick />}
    </div>
  );
}

function ModelConfigurationEditor({
  row,
  configuration,
  onChange,
}: {
  row: Row;
  configuration: ModelConfiguration;
  onChange: (next: Partial<ModelConfiguration>) => void;
}) {
  const levels = effortLevelsForRow(row);
  const stops: ChatSpeed[] = ["off"];
  if (rowSupportsFast(row)) stops.push("fast");
  if (row.family === "codex" && row.model.supportsUltrafast) stops.push("ultrafast");
  const speed = configuration.speed ?? (configuration.fast ? "fast" : "off");
  const sliderId = useId();
  const agentId = row.agent.id;
  const model = row.model.value;
  const reasoningHeadingId = useId();
  const optionsHeadingId = useId();
  const contextOptions = modelContextOptions(row.model);
  const contextValue = configuration.context ?? contextOptions?.defaultValue;
  const showOptions = stops.length > 1 || !!contextOptions;
  return (
    <div>
      {levels.length > 0 && (
        <section
          aria-labelledby={reasoningHeadingId}
          className={MENU_SURFACE_INSET}
        >
          <div
            id={reasoningHeadingId}
            data-model-section-heading="reasoning"
            className={cn(MODEL_SECTION_HEADING, "px-2")}
          >
            Reasoning
          </div>
          <div
            role="radiogroup"
            aria-label="Reasoning effort"
            className={MODEL_ITEM_STACK}
          >
            {levels.map((level) => {
              const selected = configuration.effort === level;
              return (
                <button
                  key={level}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  className={cn(
                    "hover:bg-bg3-hover text-fg1 flex w-full items-center gap-2 px-2 text-left text-xs",
                    MENU_ITEM_RADIUS,
                    MODEL_ROW_HEIGHT,
                  )}
                  onClick={() => onChange({ effort: level })}
                >
                  <span className="min-w-0 flex-1">
                    {effortLabel(agentId, level)}
                  </span>
                  {selected && <Check className="size-3.5 shrink-0" />}
                </button>
              );
            })}
          </div>
        </section>
      )}
      {showOptions && (
        <section
          aria-labelledby={optionsHeadingId}
          className={cn(
            MENU_SURFACE_INSET,
            levels.length > 0 && "border-border2 border-t",
          )}
        >
          <div
            id={optionsHeadingId}
            data-model-section-heading="options"
            className={cn(MODEL_SECTION_HEADING, "px-2")}
          >
            Options
          </div>
          {stops.length > 1 && <div
            className={cn(
              "text-fg1 flex items-center gap-3 px-2 text-xs",
              MENU_ITEM_RADIUS,
              MODEL_ROW_HEIGHT,
            )}
          >
            <label htmlFor={sliderId} className="min-w-0 flex-1 cursor-pointer">{speed === "ultrafast" ? "Ultrafast" : "Fast"}</label>
            <StepSlider
              id={sliderId} label={`Fast mode for ${model}`}
              value={Math.max(0, stops.indexOf(speed))}
              stops={stops.map(stop => stop === "off" ? "Off" : stop === "fast" ? "Fast" : "Ultrafast")}
              onChange={index => onChange({ fast: index > 0, speed: stops[index] })}
            />
          </div>}
          {contextOptions && (
            <ContextSizeRow
              model={model}
              options={contextOptions.options}
              value={contextValue}
              onChange={(context) => onChange({ context })}
            />
          )}
        </section>
      )}
    </div>
  );
}

/** Options → Context: the current size, then a submenu of the sizes the
 *  model offers. Shown only when there is more than one. */
function ContextSizeRow({
  model,
  options,
  value,
  onChange,
}: {
  model: string;
  options: ContextSizeOption[];
  value: string | undefined;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find((option) => option.value === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Context size for ${model}`}
          data-model-context-trigger
          className={cn(
            "hover:bg-bg3-hover text-fg1 flex w-full items-center gap-2 px-2 text-left text-xs",
            MENU_ITEM_RADIUS,
            MODEL_ROW_HEIGHT,
          )}
        >
          <span className="min-w-0 flex-1">Context</span>
          {current && <span className="text-fg3 tabular-nums">{current.label}</span>}
          <ChevronRight className="text-fg3 size-3.5 shrink-0" aria-hidden="true" />
        </button>
      </PopoverTrigger>
      <PopoverContent side="right" align="start" className="w-32">
        <div role="radiogroup" aria-label="Context size" className={MODEL_ITEM_STACK}>
          {options.map((option) => {
            const selected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={selected}
                className={cn(
                  "hover:bg-bg3-hover text-fg1 flex w-full items-center gap-2 px-2 text-left text-xs",
                  MENU_ITEM_RADIUS,
                  MODEL_ROW_HEIGHT,
                )}
                onClick={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
              >
                <span className="min-w-0 flex-1 tabular-nums">{option.label}</span>
                {selected && <Check className="size-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
