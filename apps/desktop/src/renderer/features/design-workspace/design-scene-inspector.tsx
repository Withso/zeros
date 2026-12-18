import { useState } from "react";
import { Tabs, TabsContent } from "../../shared/ui/primitives";
import { DesignFloatingPanel } from "./design-floating-panel";
import { DesignFrameList } from "./design-frame-picker";
import { InspectorSection } from "./design-inspector-kit";
import { DesignInspectorTabs } from "./design-inspector-tabs";
import type { SceneFrame } from "./design-scene";

export function DesignSceneInspector({ workspaceId, page, selection, frame, onReveal }: {
  workspaceId: string;
  page: { title: string; frames: readonly { id: string; title: string }[] };
  selection: readonly string[];
  frame: SceneFrame | undefined;
  onReveal: (id: string) => void;
}) {
  const [layers, setLayers] = useState(false);
  const title = frame?.title || (selection.length ? selection.length + " selected" : page.title);
  return (
    <DesignFloatingPanel
      workspaceId={workspaceId}
      active
      visible
      layersExpanded={layers}
      layers={layers && (
        <div className="flex min-h-0 flex-1 flex-col p-2">
          <DesignFrameList embedded items={page.frames} value={selection.at(-1) ?? ""} onChange={onReveal} />
        </div>
      )}
      inspector={
        <Tabs data-design-inspector="" value={layers ? "layers" : "style"}
          onValueChange={tab => setLayers(tab === "layers")} className="flex min-h-0 flex-1 flex-col">
          <DesignInspectorTabs workspaceId={workspaceId} styleTab layers layersShown={layers} />
          <TabsContent value="style" className="min-h-0 flex-1 overflow-auto">
            <InspectorSection title={title}>
              {frame ? (
                <dl className="text-fg2 grid grid-cols-2 gap-2 text-xs">
                  <dt>X</dt><dd>{frame.x}</dd>
                  <dt>Y</dt><dd>{frame.y}</dd>
                  <dt>Width</dt><dd>{frame.width}</dd>
                  <dt>Height</dt><dd>{frame.height}</dd>
                </dl>
              ) : (
                <span className="text-fg2 text-xs">
                  {selection.length ? "Select one frame for details." : page.frames.length + " frames"}
                </span>
              )}
            </InspectorSection>
          </TabsContent>
        </Tabs>
      }
    />
  );
}
