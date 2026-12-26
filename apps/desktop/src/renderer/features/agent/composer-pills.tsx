import { ModelMetadata } from "./model-metadata";
import type { ChatSpeed } from "@zeros/protocol/codex-service-tiers";
// Composer toolbar pills (model, effort, permissions, context). All state is
// per-chat and dispatched through UPDATE_CHAT_SETTINGS; no local component
// state.

import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from "react";
import {
  ChevronDown,
  Map as MapIcon,
  Shield,
  ShieldEllipsis,
  ShieldHalf,
  ShieldQuestionMark,
  type LucideIcon,
} from "lucide-react";
import type { ChatEffort } from "../../state/store";
import type { InitializeResponse, SessionMode } from "../../platform/bridge/agent-events";
import {
  agentFamily,
  modelsForAgent as catalogModelsForAgent,
  configuredModelLabelParts,
  effortLabel,
  permissionMenuItems,
  permissionToggleState,
  resolveModelOption,
} from "./model-catalog";
import type { ExecutionBoundaryStatus } from "@zeros/protocol/containment";
import type { ModelConfiguration } from "./model-preferences";
import { AgentModelMenu, type AgentModelSelection, type OfferedAgent } from "./agent-model-menu";
import { AgentIcon } from "./agent-icon";
import { useSelectedOpenCodeModels } from "./opencode-model-selection";
import { Tooltip } from "@/renderer/shared/ui/primitives";
import {
  resolvePermissionFeedbackPlacement,
  type PermissionFeedbackPlacement,
} from "./permission-feedback-placement";
import "./composer-pills.css";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";
import { sessionOptionLabel, type SelectSessionOption } from "./session-config-options";
import { ComposerConcealedContext } from "./composer-concealed";
import { AgentSessionOptionPill } from "./agent-session-options";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { subscribeActiveTeam } from "../team/active-team";
import { getActiveOrganizationIdSnapshot, getActiveOrganizationSnapshot, subscribeOrganizationSnapshots } from "../team/team-store";
import { agentModelOwner, DEVICE_MODEL_OWNER } from "../team/personal-organization";

export { ComposerConcealedContext } from "./composer-concealed";

// Wave 3 close-out (2026-05-16): the in-file useClickAway helper that
// every pill once shared was deleted. All pills now use shadcn Popover,
// which handles outside-click + Esc natively. If a future pill needs a
// custom outside-click again, prefer Popover or add a small typed hook
// in apps/desktop/src/renderer/shared/lib/ rather than redefining it inline here.

// The one canonical composer-toolbar pill chrome. Density variants pass an
// override through cn(TOOLBAR_PILL, …) so tailwind-merge resolves the px delta.
// Every toolbar control is 28px with 6px corners and the shared icon-button
// hover (selected-bg). Labels are text-xs, under the editor's 14px reading
// size, so chrome reads quieter than the text being written.
export const TOOLBAR_PILL =
  "inline-flex h-7 items-center gap-1 rounded-md border-0 bg-transparent px-2 py-0 text-xs font-medium text-fg2 cursor-pointer transition-[background-color,color] duration-base ease-out hover:bg-selected-bg hover:text-fg1";

export const TOOLBAR_PILL_ACTIVE =
  "inline-flex h-7 items-center gap-1.5 rounded-md border-0 bg-selected-bg px-2 py-0 text-xs font-medium text-yellow-text cursor-pointer transition-[background-color,color] duration-base ease-out";

const noModelLabelOwner = () => null;
const noModelLabelSubscription = () => () => {};

function modelLabelOwner(): string | null {
  const organization = getActiveOrganizationSnapshot();
  if (organization) return agentModelOwner(organization);
  return getActiveOrganizationIdSnapshot() === null ? DEVICE_MODEL_OWNER : null;
}

function subscribeModelLabelOwner(listener: () => void): () => void {
  const stopSelection = subscribeActiveTeam(listener);
  const stopSnapshot = subscribeOrganizationSnapshots(listener);
  return () => { stopSelection(); stopSnapshot(); };
}

// Opens the unified agent+model menu. A same-agent pick calls `onChange`; a
// pick under another agent calls `onSelectAgentModel`, since a chat's agentId
// is set once.

export function ModelPill({
  agents,
  offered,
  onManageOffered,
  agentsPending = false,
  agentsFailed = false,
  organizationLocal = false,
  agentId,
  iconUrl,
  initialize,
  value,
  effort,
  fast, speed,
  onChange,
  onConfigure,
  onRefreshModels,
  onReadAgents,
  place,
  onSelectAgentModel,
  redirectCrossAgent,
  onCloseFocus,
  active = true,
  liveModel,
  disabled = false,
  discoveryCwd,
}: {
  agents?: BridgeRegistryAgent[] | null;
  /** The agents of another computer with their models, in place of `agents`.
   *  `initialize` then holds the chat's own agent's models. */
  offered?: readonly OfferedAgent[];
  onManageOffered?: () => void;
  /** The workspace's registry has not answered yet, so an empty list is not "no agents". */
  agentsPending?: boolean;
  agentsFailed?: boolean;
  organizationLocal?: boolean;
  agentId: string | null;
  /** Optional brand-logo URL fallback. Usually unset — AgentIcon prefers
   *  the bundled SVG keyed by agentId (claude/codex/cursor/…). */
  iconUrl?: string | null;
  /** When provided, the agent's advertised capabilities
   *  (initialize._meta.models) refine the curated rows' effort/Fast/selectable
   *  state. Names stay curated — see model-catalog's overlayLiveCapabilities. */
  initialize: InitializeResponse | null;
  value: string | null;
  /** Null: as the agent starts it, on a computer that doesn't say how. */
  effort: ChatEffort | null;
  fast: boolean;
  speed?: ChatSpeed;
  onChange: (next: string | null) => void;
  onConfigure: (configuration: ModelConfiguration, changed: Partial<ModelConfiguration>) => void;
  /** Called on opening, so that agents that couldn't be read are asked for again. */
  onReadAgents?: () => void;
  /** The chat and its workspace, see AgentModelMenu. */
  place?: string;
  /** Optional cloud metadata revalidation. Opens immediately with the retained
   * snapshot; the worker and control plane bound provider discovery. */
  onRefreshModels?: () => void;
  /** A pick under a DIFFERENT agent (the unified dropdown lists them all).
   *  Omitted ⇒ cross-agent rows still render but picking one is a no-op. */
  onSelectAgentModel?: (sel: AgentModelSelection) => void;
  /** True when a pick under another agent opens a new chat (a started cloud
   *  chat) — those rows then show a ↗ in the dropdown. */
  redirectCrossAgent?: boolean;
  active?: boolean;
  liveModel?: SelectSessionOption;
  disabled?: boolean;
  discoveryCwd?: string | null;
  /** Gives the keyboard back to the host composer after a pick or Escape. */
  onCloseFocus?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [pickedLabel, setPickedLabel] = useState<{ scope: string; agentId: string; value: string; label: string } | null>(null);
  // Close while the host composer is concealed (see ComposerConcealedContext).
  // The derived prop closes in the SAME render the composer hides (no
  // one-frame strand at the viewport origin); the effect syncs local state so
  // the popover doesn't spring back open when the composer returns.
  const concealed = useContext(ComposerConcealedContext);
  const managed = agents?.some(agent => agent.id === agentId && agent.managedAcp) === true;
  const localDiscovery = discoveryCwd !== undefined && !isCloudWorkspace(discoveryCwd);
  const canDiscover = localDiscovery && agents?.some(agent => agent.managedAcp);
  const readsLabelOwner = canDiscover && active && !concealed;
  const owner = useSyncExternalStore(readsLabelOwner ? subscribeModelLabelOwner : noModelLabelSubscription,
    readsLabelOwner ? modelLabelOwner : noModelLabelOwner, noModelLabelOwner);
  const labelScope = owner === null ? null : JSON.stringify([owner, discoveryCwd]);
  useEffect(() => {
    if ((concealed || !active) && open) setOpen(false);
  }, [concealed, active, open]);

  const openCode = agentFamily(agentId) === "opencode";
  const openCodeModels = useSelectedOpenCodeModels(openCode);
  // Curated rows, capability-overlaid from the agent's advertised
  // `_meta.models` (via the `initialize` prop) or the cold-start floor — both
  // reactive to prop changes, so no manual catalog warm/refresh is needed (the
  // remote system is gone). The label the pill prints is curated either way, so
  // it does not shift when live discovery lands mid-session.
  const models = catalogModelsForAgent(agentId, initialize, undefined, organizationLocal, openCodeModels);
  // A null model means "the agent's global default". resolveModelOption is the
  // ONE place that chain lives, and the Effort/Fast capability gates plus the
  // spawn env resolve through it too — so the pill, the menu's ✓, the toggles,
  // and the model the engine actually runs can never disagree.
  const current =
    models.find((m) => m.value === value) ??
    resolveModelOption(agentId, value ?? null, initialize, openCodeModels);
  const activeValue = liveModel?.currentValue ?? (managed ? value : current?.value ?? value);
  const exactPickedLabel = labelScope && pickedLabel?.scope === labelScope && pickedLabel.agentId === agentId && pickedLabel.value === value
    ? pickedLabel.label : null;
  const displayLabel = liveModel || managed ? {
    model: liveModel ? sessionOptionLabel(liveModel) : exactPickedLabel ?? value ?? "Model", metadata: [],
  } : configuredModelLabelParts(
    agentId,
    activeValue,
    current?.liveRequired && agentFamily(agentId) === "codex" && !models.includes(current)
      ? "Model" : current?.label ?? ((offered || openCode) && value ? value : "Model"),
    effort,
    fast,
    initialize, speed,
  );

  // If the agent family has no catalog (unknown wrapper) AND the agent
  // didn't advertise its own models either, hide the pill — a dropdown
  // with no choices is confusing.
  if (!offered && !liveModel && !canDiscover && !((managed || openCode) && value) && models.length === 0) return null;

  return (
    <AgentModelMenu
      agents={agents}
      offered={offered}
      onManageOffered={onManageOffered}
      agentsPending={agentsPending}
      agentsFailed={agentsFailed}
      onReadAgents={onReadAgents}
      place={place}
      organizationLocal={organizationLocal}
      initialize={initialize}
      value={{ agentId, model: activeValue, effort, fast, speed }}
      liveModel={liveModel}
      discoveryCwd={discoveryCwd}
      open={open && !concealed && active && !(offered && disabled)}
      onOpenChange={(nextOpen) => { if (nextOpen && active && !concealed) { onReadAgents?.(); onRefreshModels?.(); } setOpen(nextOpen); }}
      redirectCrossAgent={redirectCrossAgent}
      onCloseFocus={onCloseFocus}
      onConfigure={onConfigure}
      dockShortcuts={active && !concealed && !disabled}
      onSelect={(sel) => {
        if (labelScope && sel.model && sel.modelLabel?.trim() && agents?.some(agent => agent.id === sel.agentId && agent.managedAcp)) {
          setPickedLabel({ scope: labelScope, agentId: sel.agentId, value: sel.model, label: sel.modelLabel });
        }
        const family = agentFamily(sel.agentId);
        if (sel.agentId === agentId || !liveModel && family && family === agentFamily(agentId)) {
          onChange(sel.model);
        } else {
          onSelectAgentModel?.(sel);
        }
      }}
    >
      {/* The agent's coloured 12px logo, the label, then a caret (Chat-Pick-01). */}
      <button type="button" className={`${TOOLBAR_PILL} min-w-0`} disabled={disabled}>
        <AgentIcon
          agentId={agentId}
          iconUrl={iconUrl ?? null}
          size={12}
          className="shrink-0"
        />
        <span className="sr-only">
          Model: {/* "Default model" says nothing without its agent. */ activeValue === "" && offered?.find(agent => agent.id === agentId)?.name.concat(", ")}{displayLabel.model} {displayLabel.metadata.join(" ")}
        </span>
        <span
          data-model-pill-label
          aria-hidden="true"
          className="min-w-0 overflow-hidden text-ellipsis whitespace-nowrap"
        >
          <span data-model-pill-name>{displayLabel.model} </span>
          {displayLabel.metadata.length > 0 && (
            <span data-model-pill-metadata className="text-fg2">
              <ModelMetadata parts={displayLabel.metadata} />
            </span>
          )}
        </span>
        <ChevronDown aria-hidden="true" data-model-pill-caret className="text-fg3 size-3 shrink-0" />
      </button>
    </AgentModelMenu>
  );
}

// A text-only toggle that cycles the model's effort ladder (wrapping; default
// High). No resting background; the label drops in only on a user click (see
// labelAnimKey).

type LiveComposerOptionProps = {
  option: SelectSessionOption;
  pending?: boolean;
  onChange: (id: string, value: string | boolean) => void;
};

type NativeEffortPillProps = {
  /** The agent whose family brands the effort tiers (e.g. Codex "Ultra" vs
   *  Claude "Ultracode" for the same internal level). Drives {@link effortLabel}. */
  agentId: string | null;
  /** Ordered effort ladder this model exposes (from effortLevelsFor). The
   *  toggle cycles through it, wrapping. */
  levels: ChatEffort[];
  value: ChatEffort;
  onChange: (v: ChatEffort) => void;
};

export function EffortPill(props: NativeEffortPillProps | LiveComposerOptionProps) {
  if ("option" in props) return <AgentSessionOptionPill {...props} label="Reasoning" />;
  return <NativeEffortPill {...props} />;
}

function NativeEffortPill({ agentId, levels, value, onChange }: NativeEffortPillProps) {
  // The drop-in replays only on a user click, never on mount or when another
  // chat's value renders: onClick arms `userToggledRef`, and the layout effect
  // bumps the key only when it is set, before paint so nothing flashes. Hooks sit
  // above the early return.
  const [labelAnimKey, setLabelAnimKey] = useState(0);
  const userToggledRef = useRef(false);
  useLayoutEffect(() => {
    if (userToggledRef.current) {
      userToggledRef.current = false;
      setLabelAnimKey((k) => k + 1);
    }
  }, [value]);

  if (levels.length === 0) return null;
  // Locate the current value in the ladder; if it's not present (e.g. the
  // model changed from Opus→Sonnet and value was "ultracode"), fall back to
  // "high" for display + cycle origin.
  let idx = levels.indexOf(value);
  if (idx < 0) idx = Math.max(0, levels.indexOf("high"));
  const current = levels[idx] ?? value;
  const label = effortLabel(agentId, current);
  const next = levels[(idx + 1) % levels.length];

  return (
    <Tooltip label="Reasoning">
      <button
        type="button"
        onClick={() => {
          // Arm the label animation only for a real cycle (a single-level ladder
          // has next === current — clicking changes nothing, so don't animate).
          if (next !== current) userToggledRef.current = true;
          onChange(next);
        }}
        aria-label={`Reasoning effort: ${label}`}
        className="text-fg2 hover:bg-selected-bg hover:text-fg1 inline-flex h-7 cursor-pointer items-center overflow-hidden rounded-md border-0 px-2 py-0 text-xs font-medium transition-[background-color,color] duration-base ease-out"
      >
        {/* Label — drops in gently from the top, but ONLY on a user toggle. The
            key is bumped solely by the click path (labelAnimKey), so a remount
            (tab switch / refresh / workspace change) renders at key 0 with no
            animation class; the first real click flips key→1 and replays it. */}
        <span
          key={labelAnimKey}
          className={
            labelAnimKey > 0
              ? "[animation:zeros-effort-label-in_520ms_cubic-bezier(0.22,1,0.36,1)_both]"
              : undefined
          }
        >
          {label}
        </span>
      </button>
    </Tooltip>
  );
}

export function FastPill({
  active,
  onToggle,
}: {
  active: boolean;
  onToggle: () => void;
}) {
  return (
    <Tooltip label="Fast mode">
      <button
        type="button"
        onClick={onToggle}
        aria-pressed={active}
        aria-label={active ? "Disable fast mode" : "Enable fast mode"}
        className={active ? TOOLBAR_PILL_ACTIVE : TOOLBAR_PILL}
      >
        <ModelMetadata parts={["Fast"]} />
      </button>
    </Tooltip>
  );
}

// Icon-only permission-mode toggle. Clicking cycles the agent's real native
// modes in menu order (wrapping), and the picked name flashes beside it for 3s;
// hover names the current mode. Each family's modes get their own icon:
//
//   Claude: Manual=shield-question-mark · Accept Edits=shield-ellipsis ·
//           Plan=map · Auto=shield · Bypass=shield-half
//   Codex:  Ask for approval=map · Approve for me=shield · Full access=shield-half
//   Cursor: Ask=map · Auto=shield · Full access=shield-half
//
// The "map" modes (the agent proposes instead of acting) also draw the dashed
// composer frame (permissionModeShowsFrame, PlanModeFrame). The icon drop-in is
// click-armed like EffortPill's labelAnimKey.

/** family → native mode id → toggle icon (see the box comment above). */
const PERMISSION_MODE_ICONS: Record<string, Record<string, LucideIcon>> = {
  claude: {
    default: ShieldQuestionMark,
    "accept-edits": ShieldEllipsis,
    plan: MapIcon,
    auto: Shield,
    bypass: ShieldHalf,
  },
  codex: {
    ask: MapIcon,
    "read-only": MapIcon,
    "auto-edit": Shield,
    "full-access": ShieldHalf,
  },
  cursor: {
    plan: MapIcon,
    auto: Shield,
    agent: ShieldHalf,
  },
};

const PERMISSION_FEEDBACK_DURATION_MS = 3000;
const PERMISSION_FEEDBACK_BOUNDARY = "[data-permission-feedback-boundary]";
const COMPOSER_TOOLBAR_ACTIONS = "[data-composer-toolbar-actions]";

type NativePermissionToggleProps = {
  agentId: string | null;
  /** The picked model — Claude Haiku drops "auto" from the cycle. */
  model: string | null;
  boundary?: ExecutionBoundaryStatus | null;
  availableModes?: readonly SessionMode[];
  /** The bound Local session's modes; see permissionMenuItems. */
  advertisedModes?: readonly SessionMode[];
  /** The active native mode id (already coerced to one this model offers —
   *  see coerceModeIdForModel). null pre-bind ⇒ the first mode shows. */
  currentModeId: string | null;
  /** A cycle lands on the NEXT native mode id — the caller switches the live
   *  session (session/set_mode) and persists chat.lastModeId. */
  onSelectMode: (modeId: string) => void;
  /** Receives the cycle action while the toggle is shown, so the composer's
   *  Shift+Tab does exactly what a click does. Returns false when hidden. */
  cycleRef?: MutableRefObject<(() => boolean) | null>;
  disabled?: boolean;
};

export const PERMISSION_MODE_CYCLE_SHORTCUT = "⇧Tab";

export function PermissionToggle(props: NativePermissionToggleProps | LiveComposerOptionProps) {
  if ("option" in props) {
    const Icon = props.option.currentValue === "bypass" ? ShieldHalf : ShieldQuestionMark;
    return <AgentSessionOptionPill {...props} label="Permission mode" icon={Icon} iconOnly />;
  }
  return <NativePermissionToggle {...props} />;
}

function NativePermissionToggle({
  agentId,
  model,
  boundary = null,
  availableModes,
  advertisedModes,
  currentModeId,
  onSelectMode,
  cycleRef,
  disabled,
}: NativePermissionToggleProps) {
  // Same click-armed contract as EffortPill's labelAnimKey. One key drives the
  // icon and the transient name label, so rapid clicks replay both in lockstep;
  // each click re-arms the label's 3s hide timer.
  const [animKey, setAnimKey] = useState(0);
  const [labelVisible, setLabelVisible] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [feedbackPlacement, setFeedbackPlacement] =
    useState<PermissionFeedbackPlacement>("right");
  const userToggledRef = useRef(false);
  const pointerOverTriggerRef = useRef(false);
  const hideLabelTimerRef = useRef<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const feedbackRef = useRef<HTMLSpanElement | null>(null);
  useLayoutEffect(() => {
    if (userToggledRef.current) {
      userToggledRef.current = false;
      setAnimKey((k) => k + 1);
      setLabelVisible(true);
      if (hideLabelTimerRef.current) {
        window.clearTimeout(hideLabelTimerRef.current);
      }
      hideLabelTimerRef.current = window.setTimeout(() => {
        setLabelVisible(false);
        // Radix has already consumed the pointer-enter that preceded a click,
        // so a stationary pointer will not emit another event after the forced
        // closed period. Re-open explicitly once feedback ends, but only while
        // the pointer is still genuinely over the permission trigger.
        if (pointerOverTriggerRef.current) setTooltipOpen(true);
        hideLabelTimerRef.current = null;
      }, PERMISSION_FEEDBACK_DURATION_MS);
    }
  }, [currentModeId]);
  useEffect(
    () => () => {
      if (hideLabelTimerRef.current) {
        window.clearTimeout(hideLabelTimerRef.current);
      }
    },
    [],
  );
  useLayoutEffect(() => {
    if (!cycleRef) return;
    const cycle = () => {
      const trigger = triggerRef.current;
      if (!trigger || trigger.disabled) return false;
      trigger.click();
      return true;
    };
    cycleRef.current = cycle;
    return () => {
      if (cycleRef.current === cycle) cycleRef.current = null;
    };
  }, [cycleRef]);

  const measureFeedbackPlacement = useCallback(() => {
    const trigger = triggerRef.current;
    const feedback = feedbackRef.current;
    if (!trigger || !feedback) return;

    const triggerRect = trigger.getBoundingClientRect();
    const boundary = trigger.closest<HTMLElement>(PERMISSION_FEEDBACK_BOUNDARY);
    const fallbackBoundary = trigger.closest<HTMLElement>("[data-pane-root]");
    const boundaryRect = (
      boundary ?? fallbackBoundary
    )?.getBoundingClientRect();
    let boundaryRight =
      boundaryRect?.right ?? document.documentElement.clientWidth;
    const actions = boundary?.querySelector<HTMLElement>(
      COMPOSER_TOOLBAR_ACTIONS,
    );
    if (actions) {
      boundaryRight = Math.min(
        boundaryRight,
        actions.getBoundingClientRect().left,
      );
    }

    const next = resolvePermissionFeedbackPlacement({
      triggerRight: triggerRect.right,
      feedbackWidth: feedback.getBoundingClientRect().width,
      boundaryRight,
    });
    setFeedbackPlacement((current) => (current === next ? current : next));
  }, []);

  useLayoutEffect(() => {
    if (!labelVisible) return;
    measureFeedbackPlacement();

    const trigger = triggerRef.current;
    const feedback = feedbackRef.current;
    const boundary = trigger?.closest<HTMLElement>(
      PERMISSION_FEEDBACK_BOUNDARY,
    );
    const actions = boundary?.querySelector<HTMLElement>(
      COMPOSER_TOOLBAR_ACTIONS,
    );
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measureFeedbackPlacement);
    if (trigger) observer?.observe(trigger);
    if (feedback) observer?.observe(feedback);
    if (boundary) observer?.observe(boundary);
    if (actions) observer?.observe(actions);
    window.addEventListener("resize", measureFeedbackPlacement);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measureFeedbackPlacement);
    };
  }, [labelVisible, measureFeedbackPlacement]);

  const items = permissionMenuItems(agentId, model, boundary, availableModes, advertisedModes);
  // No native-mode vocabulary for this agent → no toggle. This check stays
  // below every hook because a chat can switch between supported agents.
  if (items.length === 0) return null;

  const { current, next } = permissionToggleState(agentId, items, currentModeId);
  const Icon =
    PERMISSION_MODE_ICONS[agentFamily(agentId)]?.[current.modeId] ?? Shield;
  const dropIn =
    "[animation:zeros-effort-label-in_520ms_cubic-bezier(0.22,1,0.36,1)_both]";

  return (
    // The transient name label sits OUTSIDE the button (a non-interactive
    // sibling), so only the icon itself is the click target — clicking where
    // the name flashes must NOT cycle the mode.
    <span className="relative inline-flex shrink-0 items-center">
      <Tooltip
        label={current.label}
        shortcut={cycleRef ? PERMISSION_MODE_CYCLE_SHORTCUT : undefined}
        disabled={labelVisible}
        open={labelVisible ? false : tooltipOpen}
        onOpenChange={setTooltipOpen}
      >
        <button
          ref={triggerRef}
          type="button"
          disabled={disabled}
          onPointerEnter={() => {
            pointerOverTriggerRef.current = true;
          }}
          onPointerLeave={() => {
            pointerOverTriggerRef.current = false;
          }}
          onClick={() => {
            // A tooltip that was already open after a long hover must yield to
            // the click feedback before the transient label is shown.
            setTooltipOpen(false);
            setFeedbackPlacement("right");
            // Arm the animation only for a real cycle (a single-mode list
            // has next === current — clicking changes nothing, so don't animate).
            if (next.modeId !== current.modeId) userToggledRef.current = true;
            onSelectMode(next.modeId);
          }}
          aria-label={`Permission mode: ${current.label}`}
          className="text-fg2 hover:bg-selected-bg hover:text-fg1 inline-flex h-7 cursor-pointer items-center overflow-hidden rounded-md border-0 px-2 py-0 text-xs font-medium transition-[background-color,color] duration-base ease-out disabled:pointer-events-none disabled:opacity-50"
        >
          {/* Icon — drops in gently from the top, but ONLY on a user toggle
              (keyed remount; key 0 = no animation class, same as EffortPill). */}
          <span
            key={animKey}
            className={animKey > 0 ? `flex ${dropIn}` : "flex"}
          >
            <Icon size={16} />
          </span>
        </button>
      </Tooltip>
      {/* The picked mode's name floats to the RIGHT when it fits, then moves
          above only when the toolbar boundary/actions leave insufficient room.
          Absolute positioning is load-bearing: feedback never consumes toolbar
          width or pushes this single-row composer onto a second line. It
          carries the composer's own fill, so while it shows it masks the pill
          it floats over instead of printing on top of its text. */}
      {labelVisible && (
        <span
          ref={feedbackRef}
          data-permission-mode-feedback
          data-placement={feedbackPlacement}
          className={`text-fg2 bg-bg1-raised pointer-events-none absolute z-[2] inline-flex items-center overflow-hidden py-1 pr-1.5 text-xs font-medium whitespace-nowrap ${
            feedbackPlacement === "right"
              ? "top-1/2 left-full ml-1 -translate-y-1/2"
              : "bottom-full left-1/2 mb-1 -translate-x-1/2"
          }`}
        >
          <span
            key={animKey}
            className="[animation:zeros-effort-label-in_520ms_cubic-bezier(0.22,1,0.36,1)_30ms_both]"
          >
            {current.label}
          </span>
        </span>
      )}
    </span>
  );
}

export function PlanModePill(props: LiveComposerOptionProps) {
  return <AgentSessionOptionPill {...props} icon={MapIcon} />;
}

// In the guarded modes (permissionModeShowsFrame) the composer card gets an
// SVG frame of evenly spaced dashes in --border4: native `border-style: dashed`
// has no length or spacing control. The `3 5` array paints 3-long round-capped
// dashes with 5 gaps. The svg box sits on the border's centreline (0.5px into
// the 1px border, outside the padding box absolute children start from), so
// the dashes paint exactly where the border was and the edge never steps when
// the mode toggles; rx/ry are COMPOSER_SURFACE_RADIUS − 0.5 = 17.5. Render
// inside the card (position: relative) with a transparent base border.
export function PlanModeFrame() {
  // An <svg> is a REPLACED element with an intrinsic 300×150 size — absolute
  // insets alone do NOT stretch it (it'd paint a 300×150 dotted box in the
  // corner). So give it explicit CSS dimensions: half a pixel out from the
  // padding box and one pixel larger, via calc (reliable in CSS, unlike calc
  // in SVG geometry attributes). The rect then fills the svg at a plain 100%.
  return (
    <svg
      className="pointer-events-none absolute top-[-0.5px] left-[-0.5px] z-[3] overflow-visible"
      style={{ width: "calc(100% + 1px)", height: "calc(100% + 1px)" }}
      aria-hidden="true"
    >
      <rect
        x="0"
        y="0"
        width="100%"
        height="100%"
        rx="17.5"
        ry="17.5"
        fill="none"
        strokeWidth="1"
        strokeDasharray="3 5"
        strokeLinecap="round"
        style={{ stroke: "var(--border4)" }}
      />
    </svg>
  );
}
