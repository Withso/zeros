import { Play, Stop, X } from "./design-icons";
import { useContext, type ReactNode } from "react";
import { cn } from "../../shared/ui/cn";
import { IconButton, Tooltip, PanelHeader, TabsList, TabsTrigger } from "../../shared/ui/primitives";
import { PanelHeaderActions } from "../../shared/ui/primitives/panel-header";
import { designLayersTabIds } from "./design-floating-panel";
import { DesignCardContext } from "./design-inspector-kit";
import { useDesignWorkspaceUiStore } from "./state/design-workspace-ui";

export function DesignInspectorTabs({ workspaceId, styleTab, options, layers, layersShown, children }: {
  workspaceId: string | null | undefined;
  styleTab: boolean;
  options?: boolean;
  layers: boolean;
  layersShown: boolean;
  children?: ReactNode;
}) {
  const layersTabIds = designLayersTabIds(workspaceId);
  return (
    <PanelHeader data-design-style-panel-header="" size="window">
      <TabsList aria-label="Properties" className="h-7">
        {options ? <TabsTrigger value="options">Controls</TabsTrigger> : null}
        {styleTab ? <TabsTrigger value="style">Design</TabsTrigger> : null}
        {layers ? (
          <TabsTrigger value="layers" id={layersTabIds.tab} aria-controls={layersTabIds.panel}>Layers</TabsTrigger>
        ) : null}
        {children}
      </TabsList>
      {/* Layers puts Collapse all and its selection count here (S4). */}
      {layersShown ? <PanelHeaderActions id={layersTabIds.actions} data-design-layers-actions="" /> : null}
    </PanelHeader>
  );
}

export function DesignSelectionHeader({ type, component, children }: {
  type: string;
  component?: "slot" | "part" | "instance";
  children: ReactNode;
}) {
  return (
    <div data-design-inspector-header="" data-design-selection-type={type} data-design-component-of={component}
      className={cn("flex h-10 min-w-0 items-center gap-2 pr-1.5", useContext(DesignCardContext) ? "pl-4" : "pl-3")}>
      {children}
    </div>
  );
}

export function DesignPanelClose({ workspaceId }: { workspaceId: string | null }) {
  return (
    <Tooltip label="Close" shortcut="⇧S">
      <IconButton size="compact" label="Close the full panel" onClick={() => workspaceId && useDesignWorkspaceUiStore.getState().setPanels(workspaceId, { propertiesOpen: false })}>
        <X />
      </IconButton>
    </Tooltip>
  );
}

export function DesignBaseCssContext({ label }: { label: string }) {
  return (
    <div data-design-base-css-context="" className="border-border1 text-fg2 flex shrink-0 items-center gap-2 border-b px-3 py-2 text-3xxs leading-4">
      <div className="min-w-0 flex-1">
        <div className="text-fg1 font-medium">Base CSS</div>
        <div className="truncate">{label}</div>
      </div>
    </div>
  );
}

export function DesignPlaybackButton({ file, label, stop, disabled, toggle }: {
  file: string; label: string; stop: boolean; disabled?: boolean; toggle(file: string): void;
}) {
  return (
    <Tooltip label={stop ? "Stop playback" : "Play frame"} shortcut={stop ? "Esc" : undefined}>
      <IconButton
        size="compact"
        data-design-frame-play={file}
        label={label}
        aria-pressed={stop}
        disabled={!stop && disabled}
        onClick={(event) => {
          const focused = document.activeElement === event.currentTarget;
          // The header stays mounted across the Play/Stop swap; a hidden
          // retained workspace may show the same file in its own header.
          const header = event.currentTarget.closest("[data-design-inspector-header]");
          toggle(file);
          // Play and Stop are different headers: the playing frame's, and the
          // frame's again once Stop selects it. Keyboard focus follows the
          // toggle to its other side once that header has rendered.
          if (!focused || !header) return;
          const selector = `[data-design-frame-play="${CSS.escape(file)}"][aria-pressed="${!stop}"]`;
          const follow = (frames: number) => requestAnimationFrame(() => {
            const next = header.querySelector<HTMLButtonElement>(selector);
            if (next) next.focus({ preventScroll: true });
            else if (frames > 1) follow(frames - 1);
          });
          follow(10);
        }}
      >
        {stop ? <Stop className="fill-current" /> : <Play />}
      </IconButton>
    </Tooltip>
  );
}
