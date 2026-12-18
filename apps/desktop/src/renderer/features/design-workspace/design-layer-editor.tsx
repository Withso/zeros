import { useLayoutEffect, useRef, useState } from "react";
import {
  DesignLayerPatchSchema, validLayerValue, type DesignLayer, type DesignLayerPatch, type DesignLayerProperty, type DesignLayers,
} from "@zeros/protocol/cloud-design";
import { Button, Input, Textarea } from "../../shared/ui/primitives";
import { InspectorEditField } from "./design-inspector";
import { InspectorGroup, InspectorSection } from "./design-inspector-kit";
import { DesignFrameList } from "./design-frame-picker";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";

type Target = PreviewRevision & { frameId: string };
type Session = {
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

function LayerFields({ layer, patch, disabled, update }: {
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
      {layer.text !== undefined && (
        <InspectorGroup label="Text">
          <Textarea aria-label="Text content" readOnly={disabled} rows={3} maxLength={16_384}
            value={patch.text ?? layer.text} onChange={event => {
              const text = event.target.value;
              update(text === layer.text ? { styles: patch.styles } : { ...patch, text });
            }} />
        </InspectorGroup>
      )}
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
    </>
  );
}

/** An edit belongs to the frame the user opened, even if a catalog refresh
 * arrives while they type. Only a checked reply advances its base revision. */
export function useLayerEditor(client: DesignPreviewClient, active: boolean, target: Target | undefined,
  showLayers: (visible: boolean) => void, refresh: () => void) {
  const [session, setSession] = useState<Session>();
  const pending = useRef<AbortController>();
  const saveButton = useRef<HTMLButtonElement>(null);
  const key = target && JSON.stringify([target.directory, target.directoryId, target.frameId]);
  const current = session && target && session.target.frameId === target.frameId ? session : undefined;
  useLayoutEffect(() => {
    setSession(undefined);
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

  const run = async (saving: boolean) => {
    if (!active || !target || pending.current) return;
    const layer = current?.document?.layers.find(item => item.id === current.nodeId);
    if (saving && (!current?.document || !layer || current.status !== "ready" ||
        !DesignLayerPatchSchema.safeParse(current.patch).success)) return;
    const controller = pending.current = new AbortController();
    const base = saving && current ? current : { target, patch: {} };
    setSession({ ...base, status: saving ? "saving" : "loading" });
    if (!saving) showLayers(true);
    try {
      const document = await client.layers(base.target, controller.signal, saving && current?.document && layer
        ? { nodeId: layer.id, expectedRevision: current.document.revision, patch: current.patch } : undefined);
      if (controller.signal.aborted) return;
      setSession({ target: base.target, document, patch: {}, status: "ready",
        ...(saving && layer ? { nodeId: layer.id } : {}) });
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
  const saving = current?.status === "saving";
  const dirty = !!current && (current.patch.text !== undefined || !!Object.keys(current.patch.styles ?? {}).length);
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
  return {
    editing: !!current,
    blocked: dirty || saving,
    open: () => void run(false),
    close() {
      pending.current?.abort();
      pending.current = undefined;
      setSession(undefined);
      showLayers(false);
    },
    layers: current && (
      <div className="flex min-h-0 flex-1 flex-col p-2">
        {recovery || (current.status === "loading" ? <span role="status" className="text-fg2 text-xs">Loading layers…</span>
          : current.document?.layers.length ? (
            <DesignFrameList embedded layers items={current.document.layers} value={current.nodeId ?? ""}
              onChange={nodeId => {
                setSession({ ...current, nodeId, patch: {} });
                showLayers(false);
              }} />
          ) : <span className="text-fg2 text-xs">No editable layers</span>)}
      </div>
    ),
    inspector: current && (
      <InspectorSection title={layer?.title ?? "Frame layers"}
        onKeyDownCapture={event => {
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
            <LayerFields key={JSON.stringify([current.document?.revision, layer.id])}
              layer={layer} patch={current.patch} disabled={saving || !!error}
              update={patch => setSession({ ...current, patch })} />
            {!valid && <span role="alert" className="text-red-text text-xs">Check the style values.</span>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" disabled={saving || !dirty || !!error}
                onClick={() => setSession({ ...current, patch: {} })}>Discard</Button>
              <Button ref={saveButton} variant="primary" aria-label="Save changes" disabled={!dirty || !valid || !!error || saving}
                loading={saving} onClick={() => void run(true)}>Save changes</Button>
            </div>
          </>
        ) : !error && <Button variant="secondary" onClick={() => showLayers(true)}>Choose layer</Button>}
      </InspectorSection>
    ),
  };
}
