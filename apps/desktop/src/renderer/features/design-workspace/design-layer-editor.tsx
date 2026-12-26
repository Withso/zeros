import type { DesignBoardEditor } from "./design-board-editor";
import { Redo2, Undo2 } from "./design-icons";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  DesignLayerPatchSchema, validLayerValue, type DesignStructure, type DesignLayer, type DesignLayerPatch, type DesignLayerProperty, type DesignLayers,
} from "@zeros/protocol/cloud-design";
import { Button, Input, Textarea, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../../shared/ui/primitives";
import { InspectorEditField, InspectorStyleField } from "./design-inspector";
import { DesignStyleEditor } from "./design-style-editor";
import { DESIGN_SELECTION_NODE_LIMIT } from "@zeros/protocol/design-runtime";
import { resolveDesignSelectionShortcut } from "./design-selection-shortcuts";
import { designFieldMixed } from "./design-style-mixed";
import { designNudgeStep } from "./design-movement-geometry";
import { toggleDesignTarget } from "./design-selected-targets";
import type { DesignDrawingTool } from "./design-canvas-controls";
import { measuredDesignInsertion, measuredDesignSelection, measuredStyleClient, type DesignStyleChanges } from "./design-canvas-editing";
import { designPasteParent, matchesDesignClipboardToken, writeDesignClipboardToken } from "./design-clipboard";
import { canInsertDesignFrame } from "./design-frame-insertion";
import { DesignToolbarButton, InspectorGroup, InspectorSection } from "./design-inspector-kit";
import { DesignInlineTextEditor, type NewInlineTextEdit } from "./design-inline-text-editor";
import { DesignComputedCssEditor } from "./design-computed-css-editor";
import { DesignBaseCssContext } from "./design-inspector-tabs";
import { DesignFrameList } from "./design-frame-picker";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";

type Point = { x: number; y: number };
type Target = PreviewRevision & { frameId: string };
type HistoryEntry = { nodeId: string; restore: string; selection: string[] };
type StructureChange = { nodeId: string; structure: DesignStructure; selection: string[] };
type FrameHistory = { revision: string; canvas: string; undo?: HistoryEntry[]; redo?: HistoryEntry[] };
type LayerCopy = { cut?: boolean; token: string; ids: string[]; frameId: string; revision: string; canvas: string; structure: boolean };
type Transfer = NonNullable<DesignLayerPatch["transfer"]> & { nodeId: string };
type Step = "undo" | "redo";
type Session = {
  code?: boolean;
  selection?: string[];
  delta?: Point;
  typing?: { edit: NewInlineTextEdit; change: StructureChange };
  undo?: HistoryEntry[];
  redo?: HistoryEntry[];
  target: Target;
  document?: DesignLayers;
  nodeId?: string;
  patch: DesignLayerPatch;
  status: "loading" | "ready" | "saving" | "failed" | "conflict" | "uncertain";
};

const sizes = [
  ["width", "Width"], ["height", "Height"], ["padding", "Padding"],
  ["border-radius", "Radius"], ["font-size", "Font size"], ["opacity", "Opacity"],
] as const;

function LayerFields({ layer, patch, disabled, update, children }: {
  children?: React.ReactNode;
  layer: DesignLayer;
  patch: DesignLayerPatch;
  disabled: boolean;
  update: (patch: DesignLayerPatch) => void;
}) {
  const value = (name: DesignLayerProperty) => patch.styles?.[name] === null ? "" :
    patch.styles?.[name] ?? layer.styles[name] ?? "";
  const change = (name: DesignLayerProperty, next: string) => {
    const styles = { ...patch.styles };
    if (next === (layer.styles[name] ?? "")) delete styles[name];
    else styles[name] = next || null;
    update({ ...patch, styles });
  };
  return (
    <>
      {(!!layer.options?.length || layer.text !== undefined) && <div className="flex flex-col gap-2 p-3">
      {!!layer.options?.length && (
        <InspectorGroup label="Component">
          {layer.options.map(({ name, value, fallback, overridden, choices }) => (
            <label key={name} className="text-fg2 grid grid-cols-2 items-center gap-2 text-xs">
              {name}
              {choices?.length ? <Select disabled={disabled} value={patch.options?.[name] === null ? "" : patch.options?.[name] ?? value}
                onValueChange={next => update({ ...patch, options: { ...patch.options, [name]: next === "__inherit" ? null : next } })}>
                <SelectTrigger aria-label={"Option " + name}><SelectValue placeholder={fallback} /></SelectTrigger>
                <SelectContent><SelectItem value="__inherit">Reset</SelectItem>
                  {choices.filter(choice => choice && choice !== "__inherit").map(choice => <SelectItem key={choice} value={choice}>{choice}</SelectItem>)}
                </SelectContent>
              </Select> : <Input aria-label={"Option " + name} readOnly={disabled} maxLength={2048} placeholder={fallback}
                value={patch.options?.[name] === null ? "" : patch.options?.[name] ?? value}
                onChange={event => {
                  const options = { ...patch.options };
                  const next = event.target.value;
                  if (next === value || (!next && !overridden)) delete options[name];
                  else options[name] = next || null;
                  update({ ...patch, options });
                }} />}
            </label>
          ))}
        </InspectorGroup>
      )}
      {layer.text !== undefined && (
        <InspectorGroup label="Text">
          <Textarea aria-label="Text content" readOnly={disabled} rows={3} maxLength={16_384}
            value={patch.text ?? layer.text} onChange={event => {
              const text = event.target.value;
              update({ ...patch, text: text === layer.text ? undefined : text });
            }} />
        </InspectorGroup>
      )}
      </div>}
      {children ?? <div className="flex flex-col gap-2 p-3">
      <InspectorGroup label="Inline styles">
        <div className="grid min-w-0 grid-cols-2 gap-2">
          {sizes.map(([property, label]) => (
            <InspectorEditField key={property} label={label} value={value(property)}
              disabled={disabled} emptyCommits placeholder="Auto" styleProperty={property}
              onCommit={async next => change(property, next)} />
          ))}
        </div>
        {([["color", "Text color"], ["background-color", "Background"], ["font-weight", "Font weight"]] as const)
          .map(([property, label]) => (
            <label key={property} className="text-fg2 grid grid-cols-2 items-center gap-2 text-xs">
              {label}
              <Input aria-label={label} value={value(property)} readOnly={disabled}
                placeholder={property === "font-weight" ? "400" : "Hex color"}
                aria-invalid={!!patch.styles?.[property] && !validLayerValue(property, value(property))}
                onChange={event => change(property, event.target.value)} />
            </label>
          ))}
      </InspectorGroup>
      {layer.box && (
        <InspectorGroup label="Computed">
          <dl className="text-fg2 grid grid-cols-2 gap-2 text-xs">
            {Object.entries(layer.box.computed).map(([property, computed]) => (
              <div key={property} className="contents">
                <dt>{property}</dt>
                <dd title={computed} className="truncate">{computed}</dd>
              </div>
            ))}
          </dl>
        </InspectorGroup>
      )}
      </div>}
    </>
  );
}

/** An edit belongs to the frame the user opened, even if a catalog refresh
 * arrives while they type. Only a checked reply advances its base revision. */
export function useLayerEditor(workspaceId: string, client: DesignPreviewClient, active: boolean, target: Target | undefined,
  showLayers: (visible: boolean) => void, refresh: () => void, board?: DesignBoardEditor,
  advanced?: { main(tag: string): string | undefined; visit(file: string): void }) {
  const [session, setSession] = useState<Session>();
  const clipboard = useRef<LayerCopy>();
  const histories = useRef(new Map<string, FrameHistory>());
  const pending = useRef<AbortController>();
  const draft = useRef("");
  const saveButton = useRef<HTMLButtonElement>(null);
  const key = target && JSON.stringify([target.directory, target.directoryId, target.frameId]);
  const current = session && target && session.target.frameId === target.frameId ? session : undefined;
  useLayoutEffect(() => {
    histories.current.clear();
    clipboard.current = undefined;
  }, [client]);
  useLayoutEffect(() => {
    setSession(undefined);
    if (!clipboard.current?.structure) clipboard.current = undefined;
    return () => {
      pending.current?.abort();
      pending.current = undefined;
    };
  }, [client, key]);
  useLayoutEffect(() => {
    if (active || !pending.current) return;
    pending.current.abort();
    pending.current = undefined;
    // A canceled reply does not tell us whether publication already happened.
    setSession(previous => previous?.status === "saving"
      ? { ...previous, status: "uncertain" } : undefined);
  }, [active]);

  const selection = current?.selection ?? (current?.nodeId ? [current.nodeId] : []);
  const run = async (saving: boolean, step?: Step, transfer?: Transfer, change?: StructureChange) => {
    if (!active || !target || pending.current || (saving && board?.busy)) return;
    const entry = step && current?.[step]?.at(-1);
    if (step && !entry) return;
    const nodeId = change?.nodeId ?? transfer?.nodeId ?? entry?.nodeId ?? current?.nodeId;
    const patch = change ? { structure: change.structure } : transfer ? { transfer: { parentId: transfer.parentId, duplicate: transfer.duplicate,
      beforeId: transfer.beforeId, styles: transfer.styles } }
      : entry ? { restore: entry.restore } : current?.patch;
    if (saving && (!current?.document || !nodeId || current.status !== "ready" ||
        !DesignLayerPatchSchema.safeParse(patch).success)) return;
    const controller = pending.current = new AbortController();
    const base = saving && current ? current : { target, patch: {} };
    setSession({ ...base, status: saving ? "saving" : "loading" });
    if (!saving) showLayers(true);
    try {
      const document = await client.layers(base.target, controller.signal, saving && current?.document && nodeId && patch
        ? { nodeId, expectedRevision: current.document.revision, patch } : undefined);
      if (controller.signal.aborted) return;
      const next: Session = { target: base.target, document, patch: {}, status: "ready" };
      const frameId = base.target.frameId;
      const cached = histories.current.get(frameId);
      if (!saving && document.structure && cached?.revision === document.revision && cached.canvas === base.target.revision) {
        next.undo = cached.undo;
        next.redo = cached.redo;
      }
      if (saving && current && nodeId) {
        const selected = change?.selection ?? entry?.selection ?? (transfer ? [transfer.duplicate ?? nodeId] : selection);
        const available = new Set(document.layers.map(item => item.id));
        next.selection = selected.filter(id => available.has(id));
        next.nodeId = next.selection[0];
        next.code = current.code && next.selection.length === 1;
        const clip = clipboard.current;
        if (clip?.frameId === frameId && clip.revision === current.document?.revision &&
            (transfer?.duplicate || change?.structure.kind === "paste")) clip.revision = document.revision;
        if (document.restore && board) board.record({ token: document.restore,
          layer: { frameId, nodeId, expectedRevision: document.revision, before: selection, after: next.selection } });
        else if (document.restore) {
          const inverse = { nodeId, restore: document.restore, selection };
          const undo = current.undo ?? [], redo = current.redo ?? [];
          next.undo = step === "undo" ? undo.slice(0, -1) : [...undo, inverse].slice(-24);
          next.redo = step === "undo" ? [...redo, inverse] : step === "redo" ? redo.slice(0, -1) : [];
        }
      }
      histories.current.delete(frameId);
      if (document.structure && (next.undo?.length || next.redo?.length)) {
        histories.current.set(frameId, { revision: document.revision, canvas: base.target.revision, undo: next.undo, redo: next.redo });
        if (histories.current.size > 16) histories.current.delete(histories.current.keys().next().value!);
      }
      setSession(next);
      if (saving) refresh();
    } catch (error) {
      if (controller.signal.aborted) return;
      const conflict = (error as { code?: string })?.code === "conflict";
      setSession({ ...base, status: conflict ? "conflict" : saving ? "uncertain" : "failed" });
      if (conflict) refresh();
    } finally {
      if (pending.current === controller) pending.current = undefined;
    }
  };

  const layer = current?.document?.layers.find(item => item.id === current.nodeId);
  const updates = current?.patch.updates;
  const measured = useMemo(() => layer && current?.document
    ? measuredDesignSelection(current.document, layer, { updates }) : undefined, [layer, current?.document, updates]);
  const saving = current?.status === "saving";
  const dirty = !!current && (current.patch.name !== undefined || current.patch.variant !== undefined || current.patch.slot !== undefined || !!current.typing || current.patch.text !== undefined || !!current.patch.move || !!current.patch.updates?.length ||
    !!Object.keys(current.patch.styles ?? {}).length || !!Object.keys(current.patch.options ?? {}).length);
  useLayoutEffect(() => {
    if (board && active && target && current?.status === "ready" && !dirty && current.target.revision !== target.revision)
      setSession(previous => previous === current ? { ...current, target } : previous);
  }, [active, board, target, current, dirty]);
  const valid = !dirty || !!current?.typing || DesignLayerPatchSchema.safeParse(current?.patch).success;
  const error = current?.status === "conflict" ? "The frame changed. Reloading discards your edits."
    : current?.status === "uncertain" ? "Save unconfirmed. Reload to check the file."
    : current?.status === "failed" ? "Couldn’t load layers." : null;
  const recovery = error && (
    <div className="flex flex-col items-start gap-2 p-2">
      <span role="alert" className="text-fg2 text-xs">{error}</span>
      <Button variant="secondary" aria-label="Reload frame" onClick={() => void run(false)}>Reload frame</Button>
    </div>
  );
  const canStep = (step: Step) => !!current?.[step]?.length && !dirty && !saving && !error;
  const historyKey = (event: KeyboardEvent) => {
    if ((!event.metaKey && !event.ctrlKey) || event.altKey || event.key.toLowerCase() !== "z" || event.isComposing) return;
    const step = event.shiftKey ? "redo" : "undo";
    if (!canStep(step)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) void run(true, step);
  };
  const select = (nodeId: string, move?: { x: number; y: number }, additive = false) => {
    if (!current || current.status !== "ready" || saving || (dirty && (selection.length > 1 || current.nodeId !== nodeId))) return;
    const patch = current.nodeId === nodeId ? current.patch : {};
    const frame = current.target.frameId;
    const ids = additive && !dirty && current.document?.structure
      ? toggleDesignTarget(selection.map(id => ({ frame, nodeId: id })), { frame, nodeId }).map(item => item.nodeId!)
      : [nodeId];
    if (ids.length > DESIGN_SELECTION_NODE_LIMIT) return;
    setSession({ ...current, selection: ids, nodeId: ids[0], code: ids.length === 1 && current.code,
      patch: move ? { ...patch, move } : patch });
    showLayers(false);
  };
  const stage = async (changes: DesignStyleChanges) => {
    if (!active || !current || current.typing || current.status !== "ready") return;
    setSession(previous => {
      if (previous?.document !== current.document || previous?.nodeId !== current.nodeId || previous?.status !== "ready")
        return previous;
      const updates = new Map(previous.patch.updates?.map(update => [update.nodeId, update.styles]));
      for (const [nodeId, styles] of changes)
        if (Object.keys(styles).length) updates.set(nodeId, { ...updates.get(nodeId), ...styles });
      return { ...previous, patch: { ...previous.patch, updates: Array.from(updates, ([nodeId, styles]) => ({ nodeId, styles })) } };
    });
  };
  const canTransfer = !board?.busy && active && !dirty && !saving && !error && !!measured;
  const multiple = selection.length > 1;
  const selectedLayers = useMemo(() => {
    if (!multiple || !current?.document) return [];
    const selected = new Set(current.selection);
    return current.document.layers.filter(item => selected.has(item.id));
  }, [current?.document, current?.selection, multiple]);
  const measurements = useMemo(() => {
    if (!measured || !current?.document) return [];
    return [measured, ...selectedLayers.flatMap(item => {
      if (item === layer) return [];
      const result = measuredDesignSelection(current.document!, item, { updates });
      return result ? [result] : [];
    })];
  }, [measured, current?.document, selectedLayers, layer, updates]);
  const details = useMemo(() => measurements.map(item => item.details), [measurements]);
  const editing = measured && measurements.length === selection.length && measuredStyleClient(measurements, stage);
  const roots = useMemo(() => {
    if (!current?.document || !layer || !layer.depth) return [];
    if (!multiple) return [layer];
    const roots: DesignLayer[] = [];
    let ancestorDepth = Infinity;
    const selected = new Set(current.selection);
    for (const item of current.document.layers) {
      if (item.depth <= ancestorDepth) ancestorDepth = Infinity;
      if (ancestorDepth !== Infinity || !selected.has(item.id)) continue;
      if (!item.depth) return [];
      roots.push(item);
      ancestorDepth = item.depth;
    }
    return roots;
  }, [layer, multiple, current?.selection, current?.document]);
  const copyable = () => canTransfer ? roots.map(item => item.id) : [];
  const moveGroup = multiple && roots.length && roots.every(item => item.box?.offset) ? (delta: Point) => {
    setSession(previous => {
      if (!previous || !current || previous.document !== current.document || previous.selection !== current.selection || previous.status !== "ready")
        return previous;
      const changes = new Map(previous.patch.updates?.map(item => [item.nodeId, item.styles]));
      for (const item of roots) {
        const origin = item.box!.offset!;
        const styles = { ...changes.get(item.id) };
        if (delta.x || delta.y) styles.translate = (origin.x + delta.x) + "px " + (origin.y + delta.y) + "px";
        else delete styles.translate;
        if (Object.keys(styles).length) changes.set(item.id, styles);
        else changes.delete(item.id);
      }
      const updates = Array.from(changes, ([nodeId, styles]) => ({ nodeId, styles }));
      return { ...previous, delta, patch: { ...previous.patch, updates: updates.length ? updates : undefined } };
    });
  } : undefined;
  const copies = (ids: string[]) => ids.map(nodeId => ({ nodeId, duplicate: "copy-" + crypto.randomUUID() }));
  const submit = (change: StructureChange) => void run(true, undefined, undefined, change);
  const structure = !!current?.document?.structure && !!current.document.styleTable;
  const command = (kind: "delete" | "duplicate") => {
    const ids = copyable();
    if (!ids.length) return;
    const items = copies(ids);
    submit({ nodeId: ids[0]!, structure: kind === "delete" ? { kind, ids } : { kind, items },
      selection: kind === "delete" ? [] : items.map(item => item.duplicate) });
  };
  const typing = current?.typing;
  const finishText = () => {
    if (!active || !typing || typing.change.structure.kind !== "insert" || current?.status !== "ready") return;
    if (!draft.current.trim()) {
      setSession({ ...current, typing: undefined });
      return;
    }
    submit({ ...typing.change, structure: { ...typing.change.structure, text: draft.current } });
  };
  const stylePanel = current && layer && measured && editing ? (
    <DesignStyleEditor
      details={measured.details} layoutParents={details} selectionCount={selection.length}
      active={active} disabled={saving || !!error} {...editing}
      renderField={(label, property, value, options) => {
        const mixed = options?.mixed || (multiple && designFieldMixed(details, selection.length, property, options));
        return (
          <InspectorStyleField key={property} workspaceId={workspaceId} frame={current.target.frameId}
            nodeId={layer.id} label={label} property={property} value={mixed ? "" : value} computedValue={value}
            selection={details} options={mixed ? { ...options, mixed } : options} details={measured.details}
            active={active} disabled={saving || !!error} applied={Object.hasOwn(layer.styles, property)} {...editing} />
        );
      }} />
  ) : null;
  return {
    structure,
    details: multiple ? undefined : measured?.details,
    code: !!measured && !!current?.code,
    setCode: (code: boolean) => setSession(previous => previous && previous.code !== code ? { ...previous, code } : previous),
    inlineText: active && typing && !saving && !error && (
      <DesignInlineTextEditor edit={{ ...typing.edit, initialText: draft.current }} details={null}
        onMounted={() => {}} onDraft={(_, value) => { draft.current = value; }}
        onCommit={finishText} onEscape={finishText} />
    ),
    measured: active && !typing && !saving && !error && !multiple ? measured : undefined,
    editingClient: editing,
    restoreLayer(frameId: string, document: DesignLayers, ids: string[]) {
      if (current?.target.frameId !== frameId || dirty || saving) return;
      const restored = ids.filter(id => document.layers.some(layer => layer.id === id));
      setSession({ target: current.target, status: "ready", document, patch: {}, selection: restored,
        nodeId: restored[0], code: current.code && restored.length === 1 });
    },
    reload() { if (current && !dirty && !saving) void run(false); },
    link(from: string) {
      if (!board || !canTransfer || !current?.document || multiple || !measured) return;
      const parent = designPasteParent(measured.details, false, canInsertDesignFrame(measured.details));
      if (parent) void board.apply({ kind: "link", from, to: current.target.frameId,
        destinationRevision: current.document.revision, parent }).catch(() => {});
    },
    canLink: canTransfer && !multiple,
    copy(event: React.ClipboardEvent, cut = false) {
      if (!canTransfer || !layer || !current?.document || !measured?.parent || event.defaultPrevented || window.getSelection()?.toString()) return;
      const token = crypto.randomUUID();
      const ids = copyable();
      if (!ids.length) return;
      clipboard.current = { cut, token, ids, frameId: current.target.frameId, canvas: current.target.revision,
        revision: current.document.revision, structure };
      writeDesignClipboardToken(event.clipboardData, token);
      event.preventDefault();
    },
    paste(event: React.ClipboardEvent) {
      const clip = clipboard.current;
      if (!clip || !measured || !current?.document || !canTransfer || event.defaultPrevented ||
          clip.canvas !== current.target.revision || !matchesDesignClipboardToken(event.clipboardData, clip.token)) return;
      const same = clip.frameId === current.target.frameId;
      if (same ? clip.revision !== current.document.revision : !structure || !clip.structure) return;
      const parentId = designPasteParent(measured.details, same && clip.ids.includes(layer!.id), canInsertDesignFrame(measured.details));
      if (!parentId) return;
      event.preventDefault();
      if (clip.cut) {
        if (!board) return;
        if (same) {
          if (clip.ids.length === 1) void run(true, undefined, { nodeId: clip.ids[0]!, parentId });
        } else {
          void board.apply({ kind: "move", from: clip.frameId, to: current.target.frameId,
            sourceRevision: clip.revision, destinationRevision: current.document.revision,
            ids: clip.ids, parent: parentId }).then(() => {
              if (clipboard.current === clip) clipboard.current = undefined;
            }).catch(() => {});
        }
        return;
      }
      const items = copies(clip.ids);
      if (same && items.length === 1) void run(true, undefined, { ...items[0]!, parentId });
      else if (structure) submit({ nodeId: parentId, selection: items.map(item => item.duplicate),
        structure: { kind: "paste", items, from: { frameId: clip.frameId, revision: clip.revision } } });
    },
    canvas: current?.status === "ready" && current.document ? {
      frameId: current.target.frameId, document: current.document, layer, rect: measured?.details.rect, move: current.patch.move, select,
      selectedLayers, delta: current.delta, moveGroup, typing: !!typing,
      historyKey(event: KeyboardEvent) {
        historyKey(event);
        if (!structure || !active || event.defaultPrevented || event.isComposing) return;
        if (!event.altKey && !event.ctrlKey && !event.metaKey && layer?.depth && layer.box?.offset &&
            (!multiple || moveGroup) && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
          const step = designNudgeStep(event.shiftKey);
          const origin = multiple ? current.delta ?? { x: 0, y: 0 } : current.patch.move ?? layer.box.offset;
          const x = origin.x + (event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0);
          const y = origin.y + (event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0);
          event.preventDefault();
          event.stopPropagation();
          if (moveGroup) moveGroup({ x, y });
          else select(layer.id, { x, y });
          return;
        }
        if (!canTransfer) return;
        const action = resolveDesignSelectionShortcut(event, false, !!layer);
        if (action === "duplicate" || action === "delete") {
          event.preventDefault();
          event.stopPropagation();
          command(action);
        }
      },
      draw: structure && !dirty ? (hit: DesignLayer, tool: DesignDrawingTool, start: Point, end?: Point) => {
        const change = measuredDesignInsertion(current.document!, hit, tool, start, end);
        if (!change) return;
        if (!change.text) return submit(change);
        draft.current = "";
        const { text, ...insertion } = change;
        setSession({ ...current, typing: { edit: { ...text, frame: current.target.frameId }, change: insertion } });
      } : undefined,
      nest: (input: Transfer) => { if (!dirty) void run(true, undefined, input); },
    } : undefined,
    history: (!!current?.undo?.length || !!current?.redo?.length) && (
      <>
        <DesignToolbarButton label="Undo edit" disabled={!canStep("undo")} onClick={() => void run(true, "undo")}><Undo2 /></DesignToolbarButton>
        <DesignToolbarButton label="Redo edit" disabled={!canStep("redo")} onClick={() => void run(true, "redo")}><Redo2 /></DesignToolbarButton>
      </>
    ),
    editing: !!current,
    blocked: dirty || saving,
    open: () => void run(false),
    close() {
      pending.current?.abort();
      pending.current = undefined;
      if (!clipboard.current?.structure) clipboard.current = undefined;
      setSession(undefined);
      showLayers(false);
    },
    layers: current && (
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {recovery || (current.status === "loading" ? <span role="status" className="text-fg2 text-xs">Loading layers…</span>
          : current.document?.layers.length ? (
            <DesignFrameList embedded layers items={current.document.layers} value={current.nodeId ?? ""}
              onChange={(nodeId, additive) => select(nodeId, undefined, additive)} />
          ) : <span className="text-fg2 text-xs">No editable layers</span>)}
      </div>
    ),
    inspector: current && (
      <div className="flex min-h-0 flex-1 flex-col"
        onKeyDownCapture={event => {
          if (!(event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement))
            historyKey(event.nativeEvent);
          if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "s" ||
              event.altKey || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.repeat || saving || error) return;
          // InspectorEditField commits its numeric draft on blur. Submit only
          // after React has committed that change to this same form.
          const button = saveButton.current;
          if (event.target instanceof HTMLInputElement) event.target.blur();
          requestAnimationFrame(() => {
            if (button?.isConnected && saveButton.current === button) button.click();
          });
        }}>
        {recovery}
        {typing ? (error && <Textarea readOnly aria-label="Unsaved text" value={draft.current} />) : layer ? (
          <>
            {measured && editing && current.code ? (
              <div className="flex min-h-0 flex-1 flex-col" data-design-style-panel-css-mode="">
                <DesignBaseCssContext label={layer.title} />
                <DesignComputedCssEditor key={layer.id} details={measured.details}
                  active={active} disabled={saving || !!error} onCommitStyles={editing.onCommitStyles} />
              </div>
            ) : (
            <div className="min-h-0 flex-1 overflow-auto">
            {multiple ? (
              <>
                <InspectorSection title={selection.length + " selected"}>
                  <div className="flex gap-2">
                    <Button variant="secondary" disabled={!canTransfer || !roots.length} onClick={() => command("duplicate")}>Duplicate</Button>
                    <Button variant="secondary" disabled={!canTransfer || !roots.length} onClick={() => command("delete")}>Delete</Button>
                  </div>
                </InspectorSection>
                {stylePanel}
              </>
            ) : (
            <>
            {!measured && <div className="px-3 pt-2 text-xs font-medium">{layer.title}</div>}
            {advanced && current.document && <LayerIdentity layer={layer} document={current.document} patch={current.patch}
              disabled={saving || !!error} canMove={canTransfer && structure} main={advanced.main(layer.tag)} visit={advanced.visit}
              update={patch => setSession({ ...current, patch })}
              move={transfer => void run(true, undefined, transfer)} />}
            <LayerFields key={JSON.stringify([current.document?.revision, layer.id])}
              layer={layer} patch={current.patch} disabled={saving || !!error}
              update={patch => setSession({ ...current, patch })}>
              {stylePanel}
            </LayerFields>
            </>
            )}
            </div>
            )}
            {!valid && <span role="alert" className="text-red-text text-xs">Check the style values.</span>}
            <div className="border-border1 flex shrink-0 justify-end gap-2 border-t p-2">
              <Button variant="ghost" disabled={saving || !dirty || !!error}
                onClick={() => setSession({ ...current, patch: {} })}>Discard</Button>
              <Button ref={saveButton} variant="primary" aria-label="Save changes" disabled={!dirty || !valid || !!error || saving}
                loading={saving} onClick={() => void run(true)}>Save changes</Button>
            </div>
          </>
        ) : !error && <InspectorSection title="Frame layers">
          <Button variant="secondary" onClick={() => showLayers(true)}>Choose layer</Button>
        </InspectorSection>}
      </div>
    ),
  };
}

function LayerIdentity({ layer, document, patch, disabled, canMove, main, visit, move, update }: {
  layer: DesignLayer; document: DesignLayers; patch: DesignLayerPatch; disabled: boolean; canMove: boolean;
  main?: string; visit(id: string): void; move(transfer: Transfer): void; update(patch: DesignLayerPatch): void;
}) {
  const index = document.layers.indexOf(layer);
  const parent = document.layers.slice(0, index).reverse().find(item => item.depth < layer.depth);
  const siblings: string[] = [];
  if (parent) for (const item of document.layers.slice(document.layers.indexOf(parent) + 1)) {
    if (item.depth < layer.depth) break;
    if (item.depth === layer.depth) siblings.push(item.id);
  }
  const at = siblings.indexOf(layer.id);
  const select = (field: "variant" | "slot", values: string[]) => {
    const value = patch[field] === undefined ? layer[field] : patch[field];
    return <Select disabled={disabled} value={value ?? "_default"} onValueChange={next => update({ ...patch, [field]: next === "_default" ? null : next })}>
      <SelectTrigger aria-label={field === "slot" ? "Slot" : "Variant"}><SelectValue /></SelectTrigger>
      <SelectContent><SelectItem value="_default">Default</SelectItem>
        {values.map(name => <SelectItem value={name} key={name}>{name}</SelectItem>)}
      </SelectContent>
    </Select>;
  };
  return <InspectorSection title="Layer">
    <Input value={patch.name === undefined ? layer.title : patch.name ?? ""} maxLength={120} aria-label="Layer name"
      disabled={disabled} onChange={event => update({ ...patch, name: event.target.value || null })} />
    {parent && siblings.length > 1 && <div className="flex gap-2">
      <Button variant="secondary" size="compact" disabled={!canMove || at <= 0}
        onClick={() => move({ nodeId: layer.id, parentId: parent.id, beforeId: siblings[at - 1] })}>Move up</Button>
      <Button variant="secondary" size="compact" disabled={!canMove || at === siblings.length - 1}
        onClick={() => move({ nodeId: layer.id, parentId: parent.id, beforeId: siblings[at + 2] ?? null })}>Move down</Button>
    </div>}
    {main && <Button variant="secondary" size="compact" disabled={!canMove} onClick={() => visit(main)}>Edit main</Button>}
    {layer.variants && select("variant", layer.variants)}
    {layer.slots && select("slot", layer.slots)}
  </InspectorSection>;
}
