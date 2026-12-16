// ============================================
// COMPONENT: SidebarHistoryButtons
// PURPOSE: Go back / Go forward through the sidebar destinations visited this
//          session (sidebar-navigation-history.ts).
// USED IN: AppSidebar's title band, after the resource monitor
// ============================================

import { memo, useMemo } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { ArrowLeft, ArrowRight, type LucideIcon } from "lucide-react";

import { prefetchSettingsForRepo } from "../features/settings/use-settings";
import { useWorkspaceDispatch } from "../state/store";
import { useOpenWorkspace } from "../state/use-open-workspace";
import type { WorkspaceNavigationTarget } from "./prefetch-workspace-surface";
import {
  stepSettingsHistory,
  useSettingsHistory,
} from "./settings-navigation-history";
import {
  getSidebarNavigationHistory,
  sidebarHistoryTarget,
  stepSidebarHistory,
  useSidebarNavigationHistory,
  type SidebarHistoryScope,
} from "./sidebar-navigation-history";

// The title bar's 24px control. A step with nowhere to go is
// aria-disabled, not disabled: a disabled button drops pointer events, so a
// quick second click at the end of the history would reach the title band and
// zoom the window (use-custom-window-drag.ts).
const HISTORY_BUTTON_CLS =
  "shrink-0 text-fg3 hover:bg-nav-bg-hover hover:text-fg1 aria-disabled:opacity-40 aria-disabled:hover:bg-transparent aria-disabled:hover:text-fg3";

interface SidebarHistoryButtonsProps {
  scope: SidebarHistoryScope;
  /** Warm the workspace a step would open, as its row does on hover. */
  onPrefetchWorkspace: (workspace: WorkspaceNavigationTarget) => void;
}

export const SidebarHistoryButtons = memo(function SidebarHistoryButtons({
  scope,
  onPrefetchWorkspace,
}: SidebarHistoryButtonsProps) {
  const history = useSidebarNavigationHistory();
  const dispatch = useWorkspaceDispatch();
  const openWorkspace = useOpenWorkspace();
  const canGoBack = useMemo(
    () => sidebarHistoryTarget(history, -1, scope) !== null,
    [history, scope],
  );
  const canGoForward = useMemo(
    () => sidebarHistoryTarget(history, 1, scope) !== null,
    [history, scope],
  );

  const step = (direction: -1 | 1) =>
    stepSidebarHistory(direction, scope, { dispatch, openWorkspace });
  const warm = (direction: -1 | 1) => {
    const route = sidebarHistoryTarget(
      getSidebarNavigationHistory(),
      direction,
      scope,
    )?.route;
    // An in-flight create's path does not exist yet; there is nothing to warm.
    if (route?.kind === "workspace" && !route.workspace.validationPending)
      onPrefetchWorkspace(route.workspace);
    else if (route?.kind === "repo") prefetchSettingsForRepo(route.repoRoot);
  };

  return (
    <>
      <HistoryButton
        label="Go back"
        icon={ArrowLeft}
        available={canGoBack}
        onStep={() => step(-1)}
        onWarm={() => warm(-1)}
      />
      <HistoryButton
        label="Go forward"
        icon={ArrowRight}
        available={canGoForward}
        onStep={() => step(1)}
        onWarm={() => warm(1)}
      />
    </>
  );
});

/** Back and Forward on Settings: through the Settings pages opened this
 * visit, and Back from the first one returns to the app. */
export const SettingsHistoryButtons = memo(function SettingsHistoryButtons() {
  const history = useSettingsHistory();
  return (
    <>
      <HistoryButton
        label="Go back"
        icon={ArrowLeft}
        available
        onStep={() => stepSettingsHistory(-1)}
        onWarm={noop}
      />
      <HistoryButton
        label="Go forward"
        icon={ArrowRight}
        available={history.index < history.entries.length - 1}
        onStep={() => stepSettingsHistory(1)}
        onWarm={noop}
      />
    </>
  );
});

function noop() {}

function HistoryButton({
  label,
  icon: Icon,
  available,
  onStep,
  onWarm,
}: {
  label: string;
  icon: LucideIcon;
  available: boolean;
  onStep: () => void;
  onWarm: () => void;
}) {
  return (
    <IconButton
      type="button"
      size="dense"
      className={HISTORY_BUTTON_CLS}
      label={label}
      aria-disabled={!available || undefined}
      onPointerEnter={onWarm}
      onFocus={onWarm}
      onClick={onStep}
    >
      <Icon strokeWidth={1.75} aria-hidden="true" />
    </IconButton>
  );
}
