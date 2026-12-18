import { Redo2, Undo2 } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  DesignLayerPatchSchema, validLayerValue, type DesignLayer, type DesignLayerPatch, type DesignLayerProperty, type DesignLayers,
} from "@zeros/protocol/cloud-design";
import { Button, Input, Textarea } from "../../shared/ui/primitives";
import { InspectorEditField, InspectorStyleField } from "./design-inspector";
import { DesignStyleEditor } from "./design-style-editor";
import { measuredDesignSelection, measuredStyleClient, type DesignStyleChanges } from "./design-canvas-editing";
import { designPasteParent, matchesDesignClipboardToken, writeDesignClipboardToken } from "./design-clipboard";
import { canInsertDesignFrame } from "./design-frame-insertion";
import { DesignToolbarButton, InspectorGroup, InspectorSection } from "./design-inspector-kit";
import { DesignComputedCssEditor } from "./design-computed-css-editor";
import { DesignBaseCssContext } from "./design-inspector-tabs";
import { DesignFrameList } from "./design-frame-picker";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";

type Target = PreviewRevision & { frameId: string };
type HistoryEntry = { nodeId: string; restore: string };
type Transfer = NonNullable<DesignLayerPatch["transfer"]> & { nodeId: string };
type Step = "undo" | "redo";
type Session = {
  code?: boolean;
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
          {layer.options.map(({ name, value, fallback, overridden }) => (
            <label key={name} className="text-fg2 grid grid-cols-2 items-center gap-2 text-xs">
              {name}
              <Input aria-label={"Option " + name} readOnly={disabled} maxLength={2048} placeholder={fallback}
                value={patch.options?.[name] === null ? "" : patch.options?.[name] ?? value}
                onChange={event => {
                  const options = { ...patch.options };
                  const next = event.target.value;
                  if (next === value || (!next && !overridden)) delete options[name];
                  else options[name] = next || null;
                  update({ ...patch, options });
                }} />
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
  showLayers: (visible: boolean) => void, refresh: () => void) {
  const [session, setSession] = useState<Session>();
  const clipboard = useRef<{ token: string; nodeId: string; revision: string }>();
  const pending = useRef<AbortController>();
  const saveButton = useRef<HTMLButtonElement>(null);
  const key = target && JSON.stringify([target.directory, target.directoryId, target.frameId]);
  const current = session && target && session.target.frameId === target.frameId ? session : undefined;
  useLayoutEffect(() => {
    setSession(undefined);
    clipboard.current = undefined;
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

  const run = async (saving: boolean, step?: Step, transfer?: Transfer) => {
    if (!active || !target || pending.current) return;
    const entry = step && current?.[step]?.at(-1);
    if (step && !entry) return;
    const nodeId = transfer?.nodeId ?? entry?.nodeId ?? current?.nodeId;
    const patch = transfer ? { transfer: { parentId: transfer.parentId, duplicate: transfer.duplicate,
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
      if (saving && current && nodeId) {
        next.nodeId = transfer?.duplicate ?? nodeId;
        next.code = current.code;
        if (transfer?.duplicate && clipboard.current?.nodeId === nodeId && clipboard.current.revision === current.document?.revision)
          clipboard.current.revision = document.revision;
        if (document.restore) {
          const inverse = { nodeId, restore: document.restore };
          const undo = current.undo ?? [], redo = current.redo ?? [];
          next.undo = step === "undo" ? undo.slice(0, -1) : [...undo, inverse].slice(-24);
          next.redo = step === "undo" ? [...redo, inverse] : step === "redo" ? redo.slice(0, -1) : [];
        }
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
  const dirty = !!current && (current.patch.text !== undefined || !!current.patch.move || !!current.patch.updates?.length ||
    !!Object.keys(current.patch.styles ?? {}).length || !!Object.keys(current.patch.options ?? {}).length);
  const valid = !dirty || DesignLayerPatchSchema.safeParse(current?.patch).success;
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
  const select = (nodeId: string, move?: { x: number; y: number }) => {
    if (!current || current.status !== "ready" || saving || (dirty && current.nodeId !== nodeId)) return;
    const patch = current.nodeId === nodeId ? current.patch : {};
    setSession({ ...current, nodeId, patch: move ? { ...patch, move } : patch });
    showLayers(false);
  };
  const stage = async (changes: DesignStyleChanges) => {
    if (!active || !current || current.status !== "ready") return;
    setSession(previous => {
      if (previous?.document !== current.document || previous?.nodeId !== current.nodeId || previous?.status !== "ready")
        return previous;
      const updates = new Map(previous.patch.updates?.map(update => [update.nodeId, update.styles]));
      for (const [nodeId, styles] of changes)
        if (Object.keys(styles).length) updates.set(nodeId, { ...updates.get(nodeId), ...styles });
      return { ...previous, patch: { ...previous.patch, updates: Array.from(updates, ([nodeId, styles]) => ({ nodeId, styles })) } };
    });
  };
  const editing = measured && measuredStyleClient(measured, stage);
  const canTransfer = active && !dirty && !saving && !error && !!measured;
  return {
    details: measured?.details,
    code: !!measured && !!current?.code,
    setCode: (code: boolean) => setSession(previous => previous && previous.code !== code ? { ...previous, code } : previous),
    measured: active && !saving && !error ? measured : undefined,
    editingClient: editing,
    copy(event: React.ClipboardEvent) {
      if (!canTransfer || !layer || !current?.document || !measured?.parent || event.defaultPrevented || window.getSelection()?.toString()) return;
      const token = crypto.randomUUID();
      clipboard.current = { token, nodeId: layer.id, revision: current.document.revision };
      writeDesignClipboardToken(event.clipboardData, token);
      event.preventDefault();
    },
    paste(event: React.ClipboardEvent) {
      const clip = clipboard.current;
      if (!clip || !measured || !canTransfer || event.defaultPrevented || clip.revision !== current?.document?.revision ||
          !matchesDesignClipboardToken(event.clipboardData, clip.token)) return;
      const parentId = designPasteParent(measured.details, layer?.id === clip.nodeId, canInsertDesignFrame(measured.details));
      if (!parentId) return;
      event.preventDefault();
      void run(true, undefined, { nodeId: clip.nodeId, parentId, duplicate: "copy-" + crypto.randomUUID() });
    },
    canvas: current?.status === "ready" && current.document ? {
      frameId: current.target.frameId, document: current.document, layer, rect: measured?.details.rect, move: current.patch.move, select, historyKey,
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
      clipboard.current = undefined;
      setSession(undefined);
      showLayers(false);
    },
    layers: current && (
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {recovery || (current.status === "loading" ? <span role="status" className="text-fg2 text-xs">Loading layers…</span>
          : current.document?.layers.length ? (
            <DesignFrameList embedded layers items={current.document.layers} value={current.nodeId ?? ""}
              onChange={nodeId => select(nodeId)} />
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
        {layer ? (
          <>
            {measured && editing && current.code ? (
              <div className="flex min-h-0 flex-1 flex-col" data-design-style-panel-css-mode="">
                <DesignBaseCssContext label={layer.title} />
                <DesignComputedCssEditor key={layer.id} details={measured.details}
                  active={active} disabled={saving || !!error} onCommitStyles={editing.onCommitStyles} />
              </div>
            ) : (
            <div className="min-h-0 flex-1 overflow-auto">
            {!measured && <div className="px-3 pt-2 text-xs font-medium">{layer.title}</div>}
            <LayerFields key={JSON.stringify([current.document?.revision, layer.id])}
              layer={layer} patch={current.patch} disabled={saving || !!error}
              update={patch => setSession({ ...current, patch })}>
              {measured && editing && <DesignStyleEditor
                details={measured.details}
                layoutParents={[measured.details]}
                active={active}
                disabled={saving || !!error}
                {...editing}
                renderField={(label, property, value, options) => (
                  <InspectorStyleField key={property} workspaceId={workspaceId} frame={current.target.frameId}
                    nodeId={layer.id} label={label} property={property} value={value} computedValue={value}
                    options={options} details={measured.details} active={active} disabled={saving || !!error}
                    applied={Object.hasOwn(layer.styles, property)} {...editing} />
                )} />}
            </LayerFields>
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
