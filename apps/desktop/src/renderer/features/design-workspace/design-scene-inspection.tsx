import { useLayoutEffect, useRef, useState } from "react";
import type { DesignInspectionTarget, DesignPreviewImage } from "@zeros/protocol/cloud-design";
import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, toast } from "../../shared/ui/primitives";
import { InspectorSection } from "./design-inspector-kit";
import type { DesignPreviewClient, PreviewRevision } from "./design-preview-client";
import type { DesignStyleClient } from "./design-workspace-client";
import type { SceneView } from "./design-scene-viewport";

const states = { normal: "Normal", hover: "Hover", active: "Pressed", focus: "Focus" };

export function DesignSceneInspection({ client, view, target, nodeId, repaint, style, componentBrief }: {
  componentBrief?: () => void;
  client: DesignPreviewClient;
  view: SceneView;
  target: PreviewRevision & { frameId: string };
  nodeId?: string;
  repaint(): void;
  style?: DesignStyleClient;
}) {
  const [result, setResult] = useState<DesignPreviewImage["inspection"]>();
  const [state, setState] = useState<DesignInspectionTarget["state"]>("normal");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>();
  const reset = () => {
    request.current?.abort();
    request.current = undefined;
    if (view.held) { view.held = undefined; repaint(); }
  };
  // Each view's cleanup clears only the picture held on that view.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => reset, [view]);
  const inspect = async (next: typeof state) => {
    if (!client.inspect) return;
    reset();
    const controller = request.current = new AbortController();
    setBusy(true);
    try {
      const picture = await client.inspect({ ...target, inspect: { nodeId, state: next } }, controller.signal);
      controller.signal.throwIfAborted();
      if (next !== "normal") {
        const image = new Image();
        image.src = "data:image/png;base64," + picture.png;
        await image.decode();
        controller.signal.throwIfAborted();
        view.held = { file: target.frameId, image };
        repaint();
      }
      setState(next);
      setResult(picture.inspection);
    } catch {
      if (!controller.signal.aborted) {
        setState("normal");
        setResult(undefined);
        toast.error("Couldn’t inspect frame");
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  const close = () => { reset(); setBusy(false); setState("normal"); setResult(undefined); };
  useLayoutEffect(() => {
    if (!view.held) return;
    const stop = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", stop, true);
    return () => window.removeEventListener("keydown", stop, true);
    // Register once per inspection state so the canvas's own Escape listeners keep their order.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);
  return <InspectorSection title={nodeId ? "Style sources" : "Frame checks"}>
    <div className="flex gap-2">
      {nodeId && <Select value={state} disabled={busy} onValueChange={value => void inspect(value as typeof state)}>
        <SelectTrigger aria-label="Preview state"><SelectValue /></SelectTrigger>
        <SelectContent>{Object.entries(states).map(([id, label]) =>
          <SelectItem key={id} value={id}>{label}</SelectItem>)}</SelectContent>
      </Select>}
      <Button size="compact" variant="secondary" loading={busy} onClick={() => result ? close() : void inspect("normal")}>
        {result ? "Close" : nodeId ? "Inspect" : "Check frame"}
      </Button>
    </div>
    {componentBrief && <Button variant="secondary" size="compact" onClick={componentBrief}>Draft component request</Button>}
    {result && <>
      {!nodeId && <div className="text-fg2 text-xs">{result.issues.length
        ? result.issues.map(issue => <p key={issue}>{issue}</p>) : "No issues found"}</div>}
      {nodeId && <div className="flex flex-col gap-2">
        {result.properties.map(({ source, authored, property, value }, i) =>
          <div key={i} className="flex flex-col gap-1 text-xs">
            <span className="text-fg2 truncate" title={source}>{source}</span>
            <span className="text-fg1 truncate" title={authored}>{property} {authored}</span>
            {style && /var\s*\(/.test(authored) && value && <Button variant="secondary" size="compact"
              onClick={() => void style.onCommitStyles({ [property]: value })}>Detach token</Button>}
          </div>)}
      </div>}
      {!!result.variables.length && <details>
        <summary className="text-fg2 cursor-pointer text-xs">Variables</summary>
        {result.variables.map(({ name, value }) => <div key={name} className="flex flex-col py-1 text-xs">
          <span className="text-fg1 truncate" title={name}>{name}</span>
          <span className="text-fg2 truncate" title={value}>{value}</span>
          {style && CSS.supports("color", value) && <div className="flex gap-1">
            <Button size="compact" variant="secondary" onClick={() => void style.onCommitStyles({ color: "var(" + name + ")" })}>Text color</Button>
            <Button size="compact" variant="secondary" onClick={() => void style.onCommitStyles({ "background-color": "var(" + name + ")" })}>Background</Button>
          </div>}
        </div>)}
      </details>}
    </>}
  </InspectorSection>;
}
