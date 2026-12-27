import React, { useEffect } from "react";
import { Frame, Square, Type, ChevronDown, Hand, MousePointer2, StylePanel } from "./design-icons";
import { matchesShortcutPeriod } from "../../shared/lib/shortcut-letter";
import { cn } from "../../shared/ui/cn";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuTrigger, IconButton, Toolbar, Tooltip,
} from "../../shared/ui/primitives";
import { DesignToolbarButton } from "./design-inspector-kit";

type Page = { id: string; title: string };

/** Who picked what the canvas shows goes on there: its keys work at once. */
export function focusDesignCanvas(from: Element | null | undefined): void {
  from?.closest("[data-design-workspace-surface]")
    ?.querySelector<HTMLElement>("[data-design-canvas-viewport]")?.focus({ preventScroll: true });
}

export function DesignPageMenu({
  page, pages, switchPage, triggerRef, active, pending, open, setOpen, onCloseAutoFocus, children,
}: {
  page: Page;
  pages: readonly Page[];
  switchPage: (id: string) => void;
  triggerRef?: React.Ref<HTMLButtonElement>;
  active: boolean;
  pending?: boolean;
  open: boolean;
  setOpen: (open: boolean) => void;
  onCloseAutoFocus?: React.ComponentProps<typeof DropdownMenuContent>["onCloseAutoFocus"];
  children?: React.ReactNode;
}) {
  return (
    <DropdownMenu open={open && active} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          className="zd-design-directory-trigger"
          aria-label={`Page: ${page.title}`}
          data-design-page-trigger=""
          disabled={!active || pending}
        >
          <span className="min-w-0 truncate">{page.title}</span>
          <ChevronDown aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="w-64"
        aria-label="Design pages"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DropdownMenuRadioGroup
          aria-label="Pages"
          value={page.id}
          onValueChange={switchPage}
        >
          {pages.map((candidate) => (
            <DropdownMenuRadioItem
              key={candidate.id}
              value={candidate.id}
              className="h-7"
            >
              <span className="truncate">{candidate.title}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type DesignDrawingTool = "frame" | "rectangle" | "text";

export function DesignDrawingTools({ activeTool, activateTool, disabled, creatingFrame = false }: {
  activeTool: string;
  activateTool(tool: DesignDrawingTool): void;
  disabled: boolean;
  creatingFrame?: boolean;
}) {
  return (
    <>
      <DesignToolbarButton
        label="Frame tool"
        tooltip={creatingFrame ? "Creating frame…" : "Frame"}
        shortcut="F"
        tooltipSide="top"
        tool
        pressed={activeTool === "frame"}
        disabled={disabled || creatingFrame}
        aria-keyshortcuts="F"
        onClick={() => activateTool("frame")}
      >
        <Frame />
      </DesignToolbarButton>
      <DesignToolbarButton
        label="Text tool"
        tooltip="Text"
        shortcut="T"
        tooltipSide="top"
        tool
        pressed={activeTool === "text"}
        disabled={disabled}
        aria-keyshortcuts="T"
        onClick={() => activateTool("text")}
      >
        <Type />
      </DesignToolbarButton>
      <DesignToolbarButton
        label="Rectangle tool" tooltip="Rectangle" shortcut="R" tooltipSide="top" tool
        pressed={activeTool === "rectangle"} disabled={disabled || creatingFrame} aria-keyshortcuts="R"
        onClick={() => activateTool("rectangle")}
      >
        <Square />
      </DesignToolbarButton>
    </>
  );
}

export function DesignFramePresets({ disabled, create }: {
  disabled: boolean;
  create(name: "Desktop" | "Tablet" | "Phone", width: number, height: number): void;
}) {
  return (
    <Toolbar aria-label="Frame presets" data-design-controls className="zd-design-floating-toolbar zd-design-frame-presets pointer-events-auto flex-col">
      {([["Desktop", 1440, 900], ["Tablet", 768, 1024], ["Phone", 393, 852]] as const).map(([name, w, h]) =>
        <Button key={name} variant="ghost" disabled={disabled} onClick={() => create(name, w, h)}>
          {name} · {w} × {h}
        </Button>)}
    </Toolbar>
  );
}

export function DesignCanvasTools({ activeTool, activateTool, disabled, children, presets }: {
  children?: React.ReactNode;
  presets?: React.ReactNode;
  activeTool: string;
  activateTool: (tool: "hand" | "select") => void;
  disabled: boolean;
}) {
  return (
    <div data-design-canvas-tools-rail="" className="zd-design-tools-rail pointer-events-none absolute flex">
      <div className="relative">
        <Toolbar data-design-controls role="toolbar" aria-label="Canvas tools"
          className="zd-design-floating-toolbar zd-canvas-toolbar pointer-events-auto">
          <DesignToolbarButton
            label="Select"
            shortcut="V"
            tooltipSide="top"
            tool
            pressed={activeTool === "select"}
            aria-keyshortcuts="V"
            onClick={() => activateTool("select")}
          >
            <MousePointer2 />
          </DesignToolbarButton>
          <DesignToolbarButton
            label="Hand tool"
            tooltip="Hand"
            shortcut="H"
            tooltipSide="top"
            tool
            pressed={activeTool === "hand"}
            disabled={disabled}
            aria-keyshortcuts="H"
            onClick={() => activateTool("hand")}
          >
            <Hand />
          </DesignToolbarButton>
          {children}
        </Toolbar>
        {presets}
      </div>
    </div>
  );
}

export function DesignPanelToggle({ active, panelVisible, workspaceId, findings, onTogglePanel }: {
  active: boolean;
  panelVisible: boolean;
  workspaceId: string;
  findings?: { total: number; errors: number } | undefined;
  onTogglePanel: () => void;
}) {
  return (
    <Tooltip
      label={
        (panelVisible ? "Hide properties · ⌘\\" : "Properties · ⌘\\") +
        (findings?.total ? ` · ${findings.total} ${findings.total === 1 ? "finding" : "findings"} on this page` : "")
      }
      side="bottom"
    >
      <IconButton
        label="Toggle properties panel"
        size="standard"
        className="relative hover:bg-bg1-hover"
        aria-pressed={panelVisible}
        aria-controls={`design-panel-${workspaceId}`}
        disabled={!active}
        aria-keyshortcuts={"Meta+\\ Control+\\"}
        onClick={onTogglePanel}
      >
        <StylePanel />
        {findings?.total ? (
          <span
            data-design-page-findings={findings.errors ? "error" : "warning"}
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute top-1 right-1 size-1.5 rounded-full",
              findings.errors ? "bg-red-text" : "bg-yellow-text",
            )}
          />
        ) : null}
      </IconButton>
    </Tooltip>
  );
}

/** ⌘\ / Ctrl+\ puts the properties panel away and brings it back, and ⌘.
 * does so with everything around the canvas. */
function isDesignSurfaceChord(event: KeyboardEvent, key: string): boolean {
  return (
    (key === "." ? matchesShortcutPeriod(event) : event.key === key) &&
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    !event.shiftKey &&
    !event.isComposing &&
    !event.repeat
  );
}

export function useDesignSurfaceChord(
  key: "\\" | ".",
  surfaceActive: boolean,
  workspaceId: string | null | undefined,
  sectionRef: React.RefObject<HTMLElement | null>,
  run: () => void,
) {
  // A visible Design surface owns the shortcut wherever its own focus
  // is (canvas, panel, pill) or when nothing holds focus; the conversation
  // column and other surfaces keep the chord.
  useEffect(() => {
    if (!surfaceActive || !workspaceId) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isDesignSurfaceChord(event, key)) return;
      const focused = document.activeElement;
      if (
        focused &&
        focused !== document.body &&
        !sectionRef.current?.contains(focused) &&
        !(key === "." && focused.closest("[data-design-popover]")) &&
        focused.closest<HTMLElement>("[data-design-directory-workspace]")?.dataset.designDirectoryWorkspace !== workspaceId
      ) {
        return;
      }
      event.preventDefault();
      run();
    };
    // On document, so that it always claims the chord before the shell's window
    // listeners, which use ⌘. for the sides of the window. Text fields on the
    // canvas stop their keys, and an unclaimed ⌘. goes to the View menu: capture.
    const capture = key === ".";
    document.addEventListener("keydown", onKeyDown, capture);
    return () => document.removeEventListener("keydown", onKeyDown, capture);
  }, [key, run, surfaceActive, workspaceId, sectionRef]);
}
