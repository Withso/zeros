// Annotate mode's surfaces: the toolbar button, the blue toolbar row with
// Send and its notes list, and the layer over the page (the mode's ring, the
// inline note, a pin's preview) and its card in the tab's bottom card stack.

import * as React from "react";
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  Circle,
  MoreHorizontal,
  Palette,
  Pencil,
  PictureInPicture2,
  Plus,
  RotateCw,
  Smartphone,
  Square,
  SquareMousePointer,
  Trash2,
  Undo2,
  Unlink,
  X,
  type LucideIcon,
} from "lucide-react";
import type { BrowserAppearance } from "@zeros/protocol/browser-tools";

import { cn } from "@/renderer/shared/ui/cn";
import { FLOATING_SURFACE } from "@/renderer/shared/ui/layout/surface";
import { MENU_SURFACE_RADIUS } from "@/renderer/shared/ui/menu-surface";
import { Button } from "@/renderer/shared/ui/primitives/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/renderer/shared/ui/primitives/dropdown-menu";
import { IconButton, type IconButtonSize } from "@/renderer/shared/ui/primitives/icon-button";
import { PanelHeader } from "@/renderer/shared/ui/primitives/panel-header";
import { SplitButton } from "@/renderer/shared/ui/primitives/split-button";
import { Switch } from "@/renderer/shared/ui/primitives/switch";
import { Tooltip } from "@/renderer/shared/ui/primitives/tooltip";

import { useShortcutText } from "@/renderer/state/shortcuts";
import { BrowserAppearanceMenu } from "./browser-appearance-menu";
import { useBrowserTabNoticeHost } from "./browser-frame-notices";
import { BROWSER_FEEDBACK_MS, useBrowserNotice } from "./browser-notice-store";
import {
  annotateItemLabel,
  noteItemsInOrder,
  segmentsText,
  type AnnotateNote,
  type AnnotateRect,
} from "./annotate-model";
import { AnnotateNoteEditor } from "./annotate-note-editor";
import type { AnnotateTool } from "./annotate-region";
import { AnnotateRegionLayer } from "./annotate-region-layer";
import { annotatePillClasses } from "./annotate-pill-classes";
import { useSendKeyNames } from "../settings/send-key";
import type { AnnotateSession } from "./use-annotate-session";

export const ANNOTATE_TOGGLE_LABEL = "Toggle Annotate Mode";
export const ANNOTATE_LEAVE_LABEL = "Leave Annotate mode";
export const ANNOTATE_UNAVAILABLE = "Open a web page to annotate";
const NOTE_WIDTH = 340;
const NOTE_HEIGHT = 112;
const PREVIEW_WIDTH = 280;
const EDGE = 8;
const GAP = 8;

function countLabel(count: number): string {
  return count === 1 ? "1 note" : `${count} notes`;
}

/** The note's words with each pill as its label, for one-line previews. */
export function annotateNotePreview(note: Pick<AnnotateNote, "segments" | "items">): string {
  const byId = new Map(note.items.map((item) => [item.id, item]));
  return note.segments
    .map((segment) => {
      if (segment.type === "text") return segment.text;
      const item = byId.get(segment.itemId);
      return item ? annotateItemLabel(item) : "";
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

function NoteNumber({ value, muted = false }: { value: number; muted?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-flex size-4.5 shrink-0 items-center justify-center rounded-full text-xxs leading-none font-semibold tabular-nums",
        muted ? "bg-selected-bg text-fg2" : "bg-accent-button-bg text-accent-fg",
      )}
    >
      {value}
    </span>
  );
}

// ── Toolbar button ─────────────────────────────────────────

export function AnnotateToggleButton({
  active,
  available,
  disabled,
  noteCount,
  onToggle,
  size = "standard",
}: {
  active: boolean;
  /** An http(s) page is open. */
  available: boolean;
  /** Outside the Mac app or while the page floats. */
  disabled: boolean;
  noteCount: number;
  onToggle: () => void;
  size?: IconButtonSize;
}) {
  const unavailable = !available || disabled;
  const shortcut = useShortcutText("browser-design-mode");
  const label = !available
    ? ANNOTATE_UNAVAILABLE
    : noteCount > 0
      ? `Annotate · ${countLabel(noteCount)}`
      : "Annotate";
  return (
    <Tooltip label={label} shortcut={available ? shortcut : undefined}>
      <IconButton
        size={size}
        className="relative focus-visible:border-transparent focus-visible:ring-0"
        // Unavailable stays hoverable, so its reason shows as the tooltip.
        aria-disabled={unavailable || undefined}
        onClick={() => {
          if (!unavailable) onToggle();
        }}
        aria-pressed={active}
        label={ANNOTATE_TOGGLE_LABEL}
      >
        <SquareMousePointer size={14} />
        {noteCount > 0 ? (
          <span
            aria-hidden="true"
            className="bg-accent-button-bg text-accent-fg absolute -top-0.5 -right-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full px-0.5 text-xxs leading-none font-semibold tabular-nums"
          >
            {noteCount > 99 ? "99" : noteCount}
          </span>
        ) : null}
      </IconButton>
    </Tooltip>
  );
}

// ── Notes list (Send's menu) ───────────────────────────────

/** A listed note's own words. Its tags show as pins on the page, so the row
 * leaves them out (frame 08b); a note of only picks falls back to them. */
export function annotateNoteListText(note: Pick<AnnotateNote, "segments" | "items">): string {
  return segmentsText(note.segments).replace(/\s+/g, " ").trim() || annotateNotePreview(note);
}

export function AnnotateNotesMenu({ session, pageUrl }: { session: AnnotateSession; pageUrl: string }) {
  const groups = React.useMemo(() => {
    const byPage = new Map<string, AnnotateNote[]>();
    for (const note of session.notes) {
      const list = byPage.get(note.pageUrl) ?? [];
      list.push(note);
      byPage.set(note.pageUrl, list);
    }
    return [...byPage.entries()];
  }, [session.notes]);
  const currentKey = session.pageNotes[0]?.pageUrl ?? null;
  return (
    <DropdownMenuContent align="end" className="w-80">
      {/* "4 notes" with Clear all beside it (frame 08b). Clear all is a menu
          row so the arrow keys still reach it. */}
      <div className="flex items-center justify-between gap-2">
        <DropdownMenuLabel className="min-w-0 flex-1 truncate">
          {countLabel(session.notes.length)}
        </DropdownMenuLabel>
        <DropdownMenuItem
          onSelect={session.clearNotes}
          className="text-fg3 data-[highlighted]:text-fg1 w-auto shrink-0"
          data-annotate-clear-all=""
        >
          Clear all
        </DropdownMenuItem>
      </div>
      <div className="max-h-80 overflow-y-auto">
        {groups.map(([page, notes]) => (
          <DropdownMenuGroup key={page}>
            <DropdownMenuLabel className="truncate font-mono">
              {session.pages.label(page, pageUrl)}
              {page === currentKey ? " · this page" : ""}
            </DropdownMenuLabel>
            {notes.map((note) => {
              const missing = session.missingNoteIds.has(note.id);
              const text = annotateNoteListText(note);
              return (
                <DropdownMenuItem
                  key={note.id}
                  onSelect={() => session.openListedNote(note)}
                  onPointerEnter={() => session.highlightPin(note.id)}
                  onPointerLeave={() => session.highlightPin(null)}
                  onKeyDown={(event) => {
                    // The row's own delete, for keyboards (the ✕ is pointer only).
                    if (event.key !== "Delete" && event.key !== "Backspace") return;
                    event.preventDefault();
                    session.deleteNoteById(note.id);
                  }}
                  className={cn("group/note-row", missing && "text-fg3")}
                  data-annotate-note-row={note.id}
                >
                  <NoteNumber value={note.number} muted={missing} />
                  {missing ? (
                    <Unlink aria-label="Not found on this page" className="text-fg3" />
                  ) : null}
                  <span className="min-w-0 flex-1 truncate">{text}</span>
                  <span className="-my-1 flex shrink-0 items-center opacity-0 transition-opacity duration-fast group-hover/note-row:opacity-100 group-data-[highlighted]/note-row:opacity-100 motion-reduce:transition-none">
                    <IconButton
                      size="compact"
                      label="Edit note"
                      tabIndex={-1}
                      // Its click reaches the row, which opens the note.
                    >
                      <Pencil aria-hidden="true" />
                    </IconButton>
                    <IconButton
                      size="compact"
                      label="Delete note"
                      tabIndex={-1}
                      onClick={(event) => {
                        // Deleting keeps the menu open on the rest.
                        event.preventDefault();
                        event.stopPropagation();
                        session.deleteNoteById(note.id);
                      }}
                    >
                      <X aria-hidden="true" />
                    </IconButton>
                  </span>
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        ))}
      </div>
    </DropdownMenuContent>
  );
}

// ── Drawing tools ──────────────────────────────────────────

const DRAWING_TOOLS: ReadonlyArray<{
  tool: AnnotateTool;
  label: string;
  shortcut: string;
  Icon: LucideIcon;
}> = [
  { tool: "pen", label: "Pen", shortcut: "P", Icon: Pencil },
  { tool: "ellipse", label: "Ellipse", shortcut: "O", Icon: Circle },
  { tool: "rect", label: "Rectangle", shortcut: "R", Icon: Square },
  { tool: "arrow", label: "Arrow", shortcut: "A", Icon: ArrowUpRight },
];

/** Pen, ellipse, rectangle, arrow and undo: in the hint's place while a
 * region is on the page. Tools toggle; none on gives the hand that moves a
 * region. */
function AnnotateDrawingTools({ session }: { session: AnnotateSession }) {
  return (
    <div
      role="toolbar"
      aria-label="Drawing tools"
      className="flex min-w-0 flex-1 items-center justify-center gap-0.5"
    >
      {DRAWING_TOOLS.map(({ tool, label, shortcut, Icon }) => (
        <Tooltip key={tool} label={label} shortcut={shortcut}>
          <IconButton
            tone="accent"
            aria-pressed={session.tool === tool}
            onClick={() => session.toggleTool(tool)}
            label={label}
          >
            <Icon size={14} />
          </IconButton>
        </Tooltip>
      ))}
      <span aria-hidden="true" className="bg-accent/40 mx-1 h-3.5 w-px shrink-0" />
      <Tooltip label="Undo" shortcut="⌘Z">
        <IconButton
          tone="accent"
          disabled={!session.canUndo}
          onClick={() => session.undoMark()}
          label="Undo"
        >
          <Undo2 size={14} />
        </IconButton>
      </Tooltip>
    </div>
  );
}

// ── The Annotate row ───────────────────────────────────────

export interface AnnotateToolbarProps {
  session: AnnotateSession;
  pageUrl: string;
  electron: boolean;
  onLeave: () => void;
  canvasUnavailable: string | null;
  onCanvas: () => void;
  canFloat: boolean;
  floating: boolean;
  onFloat: () => void;
  onReload: () => void;
  deviceToolbar: boolean;
  deviceToolbarUnavailable: string | null;
  onToggleDeviceToolbar: (next: boolean) => void;
  appearance: BrowserAppearance | undefined;
  onAppearanceChange: (appearance: BrowserAppearance | undefined) => void;
}

/** The whole toolbar row while Annotate is on: leave, one hint line, Send
 * with the note count once there are notes, and the menu, whose last row
 * leaves too. While Space hands the page its clicks the row goes grey. */
export function AnnotateBar({ session, pageUrl, onLeave, menuLabel, menuDisabled = false, menu, dense = false }: {
  session: AnnotateSession;
  pageUrl: string;
  onLeave: () => void;
  menuLabel: string;
  menuDisabled?: boolean;
  menu: React.ReactNode;
  /** As low as the row of a file, whose place it takes. */
  dense?: boolean;
}) {
  const held = session.spaceHeld;
  const tone = held ? undefined : "accent";
  const count = session.notes.length;
  const leaveKeys = useShortcutText("browser-design-mode");
  return (
    <PanelHeader
      size="window"
      tone={held ? "muted" : "accent"}
      className={cn("@container px-1.5", dense && "h-9")}
      data-annotate-toolbar=""
    >
      <Tooltip label={ANNOTATE_LEAVE_LABEL} shortcut={leaveKeys}>
        <IconButton tone={tone} onClick={onLeave} label={ANNOTATE_LEAVE_LABEL}>
          <X size={14} />
        </IconButton>
      </Tooltip>
      {!held && session.regions.length > 0 ? (
        <AnnotateDrawingTools session={session} />
      ) : (
      <p className="min-w-0 flex-1 truncate px-1 text-xs leading-4.5" aria-live="polite">
        {held ? (
          "Release Space to annotate"
        ) : (
          <>
            <span className="@max-xs:hidden">
              Hold <span className="font-semibold">Space</span> to use page
            </span>
            <span className="@max-lg:hidden">
              <span aria-hidden="true" className="px-1.5 opacity-60">
                ·
              </span>
              <span className="font-semibold">↑↓</span> to move up or down
            </span>
          </>
        )}
      </p>
      )}
      {count > 0 ? (
          <SplitButton
            variant="accent"
            size="compact"
            onClick={session.sendNotes}
            menuLabel="Notes"
            menu={<AnnotateNotesMenu session={session} pageUrl={pageUrl} />}
          >
            <span className="bg-accent-fg text-accent-button-bg inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-xxs leading-none font-semibold tabular-nums">
              {count}
            </span>
            Send
          </SplitButton>
      ) : null}
      <DropdownMenu>
        <Tooltip label="More">
          <DropdownMenuTrigger asChild>
            <IconButton tone={tone} disabled={menuDisabled} label={menuLabel}>
              <MoreHorizontal size={14} />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end" className="w-60">
          {menu}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onLeave}>
            <X aria-hidden="true" />
            <span className="flex-1">{ANNOTATE_LEAVE_LABEL}</span>
            {leaveKeys && <DropdownMenuShortcut>{leaveKeys}</DropdownMenuShortcut>}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </PanelHeader>
  );
}

/** The Browser's row. No Back, Forward or Reload; Canvas and picture in
 * picture move into the menu. */
export function AnnotateToolbar({
  session,
  pageUrl,
  electron,
  onLeave,
  canvasUnavailable,
  onCanvas,
  canFloat,
  floating,
  onFloat,
  onReload,
  deviceToolbar,
  deviceToolbarUnavailable,
  onToggleDeviceToolbar,
  appearance,
  onAppearanceChange,
}: AnnotateToolbarProps) {
  return (
    <AnnotateBar
      session={session}
      pageUrl={pageUrl}
      onLeave={onLeave}
      menuLabel="More browser actions"
      menuDisabled={!electron}
      menu={
        <>
          <DropdownMenuItem onSelect={onCanvas} disabledReason={canvasUnavailable}>
            <Palette aria-hidden="true" />
            <span className="flex-1">Canvas mode</span>
            <DropdownMenuShortcut>⌘\</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            onSelect={onFloat}
            disabledReason={canFloat ? null : "Open a page to float it"}
          >
            <PictureInPicture2 aria-hidden="true" />
            {floating ? "Stop floating" : "Picture in picture"}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onReload}>
            <RotateCw aria-hidden="true" />
            <span className="flex-1">Reload</span>
            <DropdownMenuShortcut>⌘R</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem
            role="menuitemcheckbox"
            aria-checked={deviceToolbar}
            disabledReason={deviceToolbarUnavailable}
            onSelect={() => onToggleDeviceToolbar(!deviceToolbar)}
          >
            <Smartphone aria-hidden="true" />
            <span className="flex-1">Device toolbar</span>
            {deviceToolbar ? <Check className="text-fg1" aria-hidden="true" /> : null}
          </DropdownMenuItem>
          <BrowserAppearanceMenu appearance={appearance} onAppearanceChange={onAppearanceChange} />
        </>
      }
    />
  );
}

// ── Over the page ──────────────────────────────────────────

function useLayerSize(ref: React.RefObject<HTMLDivElement | null>) {
  const [size, setSize] = React.useState({ width: 800, height: 600 });
  React.useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const measure = () => setSize({ width: node.clientWidth || 800, height: node.clientHeight || 600 });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

/** Below the anchor, or above it when there is no room, kept inside the
 * page with an 8px margin. */
export function annotatePopoverPosition(
  anchor: AnnotateRect | null,
  size: { width: number; height: number },
  box: { width: number; height: number },
  side: "below" | "right" = "below",
): { left: number; top: number; width: number } {
  const width = Math.min(box.width, Math.max(160, size.width - EDGE * 2));
  const rect = anchor ?? { x: EDGE, y: EDGE, width: 0, height: 0 };
  let left = side === "right" ? rect.x + rect.width + GAP : rect.x;
  let top = side === "right" ? rect.y : rect.y + rect.height + GAP;
  if (side === "right" && left + width > size.width - EDGE) left = rect.x - width - GAP;
  if (side === "below" && top + box.height > size.height - EDGE) top = rect.y - box.height - GAP;
  left = Math.min(Math.max(EDGE, left), Math.max(EDGE, size.width - width - EDGE));
  top = Math.min(Math.max(EDGE, top), Math.max(EDGE, size.height - box.height - EDGE));
  return { left, top, width };
}

function NotePopover({ session, size }: { session: AnnotateSession; size: { width: number; height: number } }) {
  const note = session.note;
  const takesKeys = note?.open === true && !note.quiet;
  const editorRef = session.editorRef;
  const sendKey = useSendKeyNames();
  // Esc hides the note without losing it; it comes back with the caret in it.
  React.useEffect(() => {
    if (takesKeys) editorRef.current?.focus();
  }, [takesKeys, editorRef]);
  if (!note) return null;
  const { open } = note;
  const position = annotatePopoverPosition(session.noteAnchor, size, {
    width: NOTE_WIDTH,
    height: NOTE_HEIGHT,
  });
  const editing = note.mode === "edit";
  const canSubmit = session.noteHasText;
  return (
    <div
      data-annotate-note=""
      role="dialog"
      aria-label={editing ? `Note ${note.number}` : "Note"}
      className={cn(
        "border-border2 pointer-events-auto absolute flex flex-col gap-1 border pt-2 pr-2 pb-1.5 pl-2.5 shadow-[var(--shadow-dropdown)]",
        FLOATING_SURFACE,
        MENU_SURFACE_RADIUS,
        // Out of the way while a region moves; it comes back under it.
        (!open || session.regionMoving) && "hidden",
      )}
      aria-hidden={!open || undefined}
      style={position}
      data-moving={session.regionMoving || undefined}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        {editing && note.number ? (
          <span className="mt-0.5">
            <NoteNumber value={note.number} />
          </span>
        ) : null}
        <AnnotateNoteEditor
          key={note.key}
          ref={session.editorRef}
          initialSegments={note.segments}
          items={session.noteItems}
          placeholder="Describe the change"
          label={editing ? `Note ${note.number}` : "Note"}
          litItemId={null}
          autoFocus={!note.quiet}
          onChange={session.onNoteChange}
          onSubmit={session.submitNote}
          onEscape={session.escape}
          onArrow={session.moveFromNote}
          onItemsRemoved={session.onItemsRemoved}
          onLightItem={session.onLightItem}
        />
      </div>
      <div className="flex h-6.5 items-center gap-2">
        {editing ? (
          <Button size="compact" variant="ghost" className="text-red-text -ml-1.5" onClick={session.deleteNote}>
            Delete
          </Button>
        ) : (
          <label className="text-fg2 flex items-center gap-2 text-3xxs">
            Multi-edit
            <Switch
              checked={session.multiEdit}
              onCheckedChange={(checked) => session.setMultiEdit(checked)}
              aria-label="Multi-edit"
            />
          </label>
        )}
        <span className="flex-1" />
        <Tooltip
          label={
            editing ? "Save note" : session.multiEdit ? "Save note" : "Add to chat"
          }
          shortcut={sendKey.glyph}
        >
          <Button
            variant="primary"
            size="icon"
            className="size-6 rounded-full border-0"
            disabled={!canSubmit}
            onClick={session.submitNote}
            aria-label={editing ? "Save note" : session.multiEdit ? "Save note" : "Add to chat"}
          >
            {editing ? (
              <Check className="size-3.5" />
            ) : session.multiEdit ? (
              <Plus className="size-3.5" />
            ) : (
              <ArrowUp className="size-3.5" />
            )}
          </Button>
        </Tooltip>
      </div>
    </div>
  );
}

function PinPreview({ session, size }: { session: AnnotateSession; size: { width: number; height: number } }) {
  const preview = session.pinPreview;
  if (!preview || session.note?.noteId === preview.note.id) return null;
  const { note } = preview;
  const items = noteItemsInOrder(note.segments, note.items);
  const position = annotatePopoverPosition(
    preview.rect,
    size,
    { width: PREVIEW_WIDTH, height: 96 },
    "right",
  );
  return (
    <div
      data-annotate-pin-preview=""
      className={cn(
        "border-border2 pointer-events-auto absolute flex flex-col gap-1.5 border p-2 text-xs leading-4.5 shadow-[var(--shadow-dropdown)]",
        FLOATING_SURFACE,
        MENU_SURFACE_RADIUS,
      )}
      style={position}
      onPointerDown={(event) => event.stopPropagation()}
      onPointerEnter={session.keepPinPreview}
      onPointerLeave={session.closePinPreviewSoon}
    >
      <div className="flex min-w-0 items-center gap-1">
        <NoteNumber value={note.number} />
        <div className="flex min-w-0 flex-1 flex-wrap gap-1">
          {items.slice(0, 4).map((item) => (
            <span
              key={item.id}
              className={cn(
                "inline-flex h-4.5 items-center rounded-sm px-1 text-xxs font-medium",
                annotatePillClasses(item.colorIndex).rest,
              )}
            >
              {annotateItemLabel(item)}
            </span>
          ))}
        </div>
        <Tooltip label="Edit">
          <IconButton size="compact" label="Edit note" onClick={() => session.startEdit(note, preview.rect)}>
            <Pencil />
          </IconButton>
        </Tooltip>
        <Tooltip label="Delete">
          <IconButton size="compact" label="Delete note" onClick={() => session.deleteNoteById(note.id)}>
            <Trash2 />
          </IconButton>
        </Tooltip>
      </div>
      <p className="text-fg1 line-clamp-3 break-words">{segmentsText(note.segments).trim()}</p>
    </div>
  );
}

/** Inside the page frame (iframe-viewport coordinates): the mode's ring, the
 * note and a pin's preview. */
export function AnnotateFrameLayer({ session, around = false }: { session: AnnotateSession; /** A native page would cover the ring, so it goes around it. */ around?: boolean }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const size = useLayerSize(ref);
  return (
    <div
      ref={ref}
      data-annotate-layer=""
      data-capturing={session.capturing || undefined}
      // A region screenshot shows the page alone: everything here steps
      // aside for its few frames (opacity, so the note keeps focus). One of a
      // native page never has what this window draws.
      className={cn("pointer-events-none absolute inset-0 z-dropdown", session.capturing && !around && "opacity-0")}
    >
      <div
        aria-hidden="true"
        className={cn(
          "border-accent absolute border-2 transition-opacity duration-fast ease-out",
          around ? "-inset-0.5" : "inset-0",
          session.spaceHeld && "opacity-35",
        )}
      />
      <AnnotateRegionLayer session={session} viewport={size} />
      <NotePopover session={session} size={size} />
      <PinPreview session={session} size={size} />
    </div>
  );
}

/** The mode's card, in the tab's bottom card stack. Confirmations (ok and
 * neutral) leave after the stack's feedback time, paused while the stack is
 * hovered or focused; warnings and errors stay until closed. Call it from a
 * component inside the tab frame, which provides the stack. */
export function useAnnotateCardNotice(session: AnnotateSession): void {
  useAnnotateCards(session, useBrowserTabNoticeHost());
}

/** The same in the card stack of `host`. */
export function useAnnotateCards(session: AnnotateSession, host: string | null): void {
  const card = session.card;
  useBrowserNotice(
    host,
    card
      ? {
          id: `annotate:${card.id}`,
          tone: card.tone ?? "neutral",
          icon: card.icon,
          title: card.title,
          description: card.description,
          body: card.body,
          actions: card.actions,
          autoDismissMs:
            card.tone === "error" || card.tone === "warn" ? undefined : BROWSER_FEEDBACK_MS,
          onClose: session.closeCard,
        }
      : null,
  );
}
