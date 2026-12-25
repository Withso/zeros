import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";
import { Frame, Image, Spline, Type } from "./design-icons";
import { designRuntimeLayerLabel } from "./design-layer-label";
import { Tabs, TabsContent, TabsTrigger } from "../../shared/ui/primitives";
import { InspectorSection } from "./design-inspector-kit";
import { DesignPlaybackButton, DesignInspectorTabs, DesignSelectionHeader } from "./design-inspector-tabs";
import type { SceneFrame } from "./design-scene";

export function DesignSceneInspector({ playback, workspaceId, page, selection, frame, layers, setLayers, details, code, setCode, inspection, children }: {
  inspection?: React.ReactNode;
  playback?: { playing: boolean; toggle(file: string): void };
  children?: React.ReactNode;
  details?: DesignRuntimeNodeDetails;
  code: boolean;
  setCode(value: boolean): void;
  workspaceId: string;
  page: { title: string; frames: readonly { id: string; title: string }[] };
  selection: readonly string[];
  frame: SceneFrame | undefined;
  layers: boolean;
  setLayers: (expanded: boolean) => void;
}) {
  const title = frame?.title || (selection.length ? selection.length + " selected" : page.title);
  const type = details && designRuntimeLayerLabel(details);
  const Glyph = type === "Text" ? Type : type === "Image" ? Image : type === "Vector Path" ? Spline : Frame;
  const mode = code ? "css" : "style";
  return (
    <Tabs data-design-inspector="" value={layers ? "layers" : mode}
      onValueChange={tab => { if (tab !== "layers") setCode(tab === "css"); setLayers(tab === "layers"); }} className="flex min-h-0 flex-1 flex-col">
      {!layers && playback && frame && <section className="border-border1 shrink-0 border-b">
        <DesignSelectionHeader type="Frame">
          <Frame className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
          <span data-design-inspector-title="" className="text-fg1 min-w-0 flex-1 truncate text-xs font-medium">{frame.title}</span>
          {playback.playing && <span data-design-frame-playing-status="" className="text-fg3 text-3xxs">Playing</span>}
          <DesignPlaybackButton file={frame.file} stop={playback.playing} label={(playback.playing ? "Stop " : "Play ") + frame.title}
            toggle={playback.toggle} />
        </DesignSelectionHeader>
      </section>}
      {!layers && type && details && <section className="border-border1 shrink-0 border-b">
        <DesignSelectionHeader type={type}>
          <Glyph className="text-fg2 size-3.5 shrink-0" aria-hidden="true" />
          <span data-design-inspector-title="" className="text-fg1 min-w-0 flex-1 truncate text-xs font-medium">{details.name}</span>
          <span className="text-fg3 shrink-0 text-3xxs leading-4">{type}</span>
        </DesignSelectionHeader>
      </section>}
      <DesignInspectorTabs workspaceId={workspaceId} styleTab layers layersShown={layers}>
        {details && <TabsTrigger value="css">Code</TabsTrigger>}
      </DesignInspectorTabs>
      <TabsContent value={mode} className="mt-0 min-h-0 flex-1 overflow-auto data-[state=active]:flex data-[state=active]:flex-col">
        {inspection}
        {children ?? <InspectorSection title={title}>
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
        </InspectorSection>}
      </TabsContent>
    </Tabs>
  );
}
