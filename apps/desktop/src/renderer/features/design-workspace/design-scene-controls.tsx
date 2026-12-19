import { useLayoutEffect, useRef, useState } from "react";
import type { BoardAction, BoardResult } from "@zeros/protocol/cloud-design";
import { Button, Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle, Input, toast } from "../../shared/ui/primitives";
import { exportDesignPng } from "../../platform/design";
import { InspectorEditField } from "./design-inspector";
import { InspectorGroup, InspectorSection } from "./design-inspector-kit";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";
import type { SceneFrame } from "./design-scene";
import { arrangeSceneFrames, type Arrangement } from "./design-scene-geometry";

const alignments: [Arrangement, string][] = [
  ["left", "Left"], ["center", "Center"], ["right", "Right"],
  ["top", "Top"], ["middle", "Middle"], ["bottom", "Bottom"],
  ["horizontal", "Horizontal"], ["vertical", "Vertical"],
];

export function DesignSceneControls({ frames, disabled, client, target, apply }: {
  frames: SceneFrame[];
  disabled: boolean;
  client: DesignPreviewClient;
  target: PreviewRevision;
  apply(action: BoardAction): Promise<BoardResult>;
}) {
  const frame = frames.length === 1 ? frames[0] : undefined;
  const [preview, setPreview] = useState<string>();
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController>();
  const changes = frames.map(f => ({ id: f.file }));
  useLayoutEffect(() => () => request.current?.abort(), []);
  const capture = async (save: boolean) => {
    if (!frame || request.current) return;
    const controller = request.current = new AbortController();
    setLoading(true);
    try {
      const picture = await client.image({ ...target, frameId: frame.file }, controller.signal);
      controller.signal.throwIfAborted();
      const url = "data:image/png;base64," + picture.png;
      if (save) await exportDesignPng(url, frame.title);
      else setPreview(url);
    } catch {
      if (!controller.signal.aborted) toast.error("Couldn’t capture frame");
    } finally {
      if (!controller.signal.aborted) setLoading(false);
      request.current = undefined;
    }
  };
  const commit = (action: BoardAction) => void apply(action).catch(() => {});
  return <InspectorSection title={frame ? "Frame" : frames.length + " selected"}>
    {frame ? <>
      <Input aria-label="Frame name" maxLength={120} disabled={disabled} defaultValue={frame.title}
        onBlur={event => {
          const title = event.currentTarget.value.trim();
          event.currentTarget.value = frame.title;
          if (title && title !== frame.title) commit({ kind: "frames", changes: [{ id: frame.file, title }] });
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") event.currentTarget.value = frame.title;
          if (event.key === "Enter" || event.key === "Escape") { event.stopPropagation(); event.currentTarget.blur(); }
        }} />
      <div className="grid grid-cols-2 gap-2">
        {(["x", "y", "width", "height"] as const).map(property => {
          const dimension = property === "width" || property === "height";
          return <InspectorEditField key={property} label={property[0]!.toUpperCase() + property.slice(1)} value={frame[property]}
            disabled={disabled} whole range={dimension ? { min: 1, max: 16384 } : { min: -1000000, max: 1000000 }}
            onCommit={async value => {
              const n = Number(value);
              if (Number.isFinite(n) && n !== frame[property])
                await apply({ kind: "frames", changes: [{ id: frame.file, [property]: n }] });
            }} />;
        })}
      </div>
    </> : <InspectorGroup label="Align">
      <div className="grid grid-cols-3 gap-1">
        {alignments.map(([command, label], i) => <Button variant="secondary" size="compact" key={command}
          aria-label={(i < 6 ? "Align " : "Distribute ") + label.toLowerCase()}
          disabled={disabled || (i >= 6 && frames.length < 3)}
          onClick={() => commit({ kind: "frames", changes: arrangeSceneFrames(frames, command) })}>{label}</Button>)}
      </div>
    </InspectorGroup>}
    <div className="grid grid-cols-2 gap-2">
      <Button variant="secondary" size="compact" disabled={disabled}
        onClick={() => commit({ kind: "frames", operation: "front", changes })}>Bring to front</Button>
      <Button variant="secondary" size="compact" disabled={disabled}
        onClick={() => commit({ kind: "frames", operation: "back", changes })}>Send to back</Button>
      <Button variant="secondary" size="compact" disabled={disabled}
        onClick={() => commit({ kind: "frames", operation: "duplicate",
          changes: frames.map(f => ({ id: f.file, x: f.x + 16, y: f.y + 16 })) })}>Duplicate</Button>
      <Button variant="secondary" size="compact" disabled={disabled} title="Keep source files"
        onClick={() => commit({ kind: "frames", operation: "remove", changes })}>Remove</Button>
      {frame && <>
        <Button variant="secondary" size="compact" disabled={disabled || loading} onClick={() => void capture(false)}>Preview</Button>
        <Button variant="secondary" size="compact" disabled={disabled || loading} onClick={() => void capture(true)}>Export PNG</Button>
      </>}
    </div>
    {frame && preview && <Dialog open onOpenChange={open => { if (!open) setPreview(undefined); }}>
      <DialogContent aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{frame.title}</DialogTitle></DialogHeader>
        <DialogBody className="overflow-auto"><img alt={frame.title} className="w-full object-contain" src={preview} /></DialogBody>
      </DialogContent>
    </Dialog>}
  </InspectorSection>;
}
