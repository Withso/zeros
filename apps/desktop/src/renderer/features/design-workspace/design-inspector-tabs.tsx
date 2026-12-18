import type { ReactNode } from "react";
import { PanelHeader, TabsList, TabsTrigger } from "../../shared/ui/primitives";
import { PanelHeaderActions } from "../../shared/ui/primitives/panel-header";
import { designLayersTabIds } from "./design-floating-panel";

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
