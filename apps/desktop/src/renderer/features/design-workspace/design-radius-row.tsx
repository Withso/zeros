import { useState } from "react";

import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import { Popover, PopoverTrigger } from "../../shared/ui/primitives";
import {
  DesignCardRow, DesignPropertyPopover, InspectorGlyph, InspectorIconButton, InspectorSegmented, keepDesignPopoverWhileEditing,
} from "./design-inspector-kit";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import { readDesignComputedStyle } from "./design-style-values";

export const DESIGN_CORNERS = [
  ["Top left", "border-top-left-radius", "radius-tl"],
  ["Top right", "border-top-right-radius", "radius-tr"],
  ["Bottom left", "border-bottom-left-radius", "radius-bl"],
  ["Bottom right", "border-bottom-right-radius", "radius-br"],
] as const;

interface DesignRadiusRowProps {
  details: DesignRuntimeNodeDetails;
  disabled: boolean;
  renderField: (label: string, property: string, value: string, options?: DesignLayoutFieldOptions) => React.ReactNode;
  onCommit: (styles: Record<string, string>, label: string) => void;
}

const radius = (details: DesignRuntimeNodeDetails, property: string) => readDesignComputedStyle(details.styles, property) || "0px";
const cornersDiffer = (details: DesignRuntimeNodeDetails) => new Set(DESIGN_CORNERS.map(([, property]) => radius(details, property))).size > 1;

function OneRadius({ details, renderField }: Pick<DesignRadiusRowProps, "details" | "renderField">) {
  const differ = cornersDiffer(details);
  return renderField("Radius", "border-radius", differ ? "" : radius(details, "border-radius"), {
    compact: true, row: true, whole: true, placeholder: differ ? "Mixed" : undefined,
  });
}

function Corners({ details, disabled, renderField, onCommit }: DesignRadiusRowProps) {
  const [each, setEach] = useState(true);
  const corner = ([label, property, icon]: (typeof DESIGN_CORNERS)[number]) => (
    <div key={property} className="grid w-18">
      {renderField(`${label} radius`, property, radius(details, property), { compact: true, whole: true, icon })}
    </div>
  );
  return (
    <div className="pt-1 pr-1 pb-1">
      <InspectorSegmented label="Radius" value={each ? "each" : "one"} disabled={disabled} className="mr-1 mb-1.5 ml-2 w-auto"
        options={[{ value: "one", label: "One radius" }, { value: "each", label: "Each corner" }]}
        onChange={(next) => {
          if (next === "one" && cornersDiffer(details)) onCommit({ "border-radius": radius(details, DESIGN_CORNERS[0][1]) }, "radius");
          setEach(next === "each");
        }} />
      {each ? (
        <>
          <DesignCardRow label="Corners">{DESIGN_CORNERS.slice(0, 2).map(corner)}</DesignCardRow>
          <DesignCardRow label="">{DESIGN_CORNERS.slice(2).map(corner)}</DesignCardRow>
        </>
      ) : <OneRadius details={details} renderField={renderField} />}
    </div>
  );
}

/** A radius is one line. Its four corners are in a card of their own. */
export function DesignRadiusRow(props: DesignRadiusRowProps) {
  return (
    <div data-design-card-row="Radius" className="flex items-center pr-1">
      <div className="min-w-0 flex-1"><OneRadius {...props} /></div>
      <Popover>
        <PopoverTrigger asChild>
          <InspectorIconButton label="Independent corners" tooltip="Each corner for itself" disabled={props.disabled}>
            <InspectorGlyph name="corners" />
          </InspectorIconButton>
        </PopoverTrigger>
        <DesignPropertyPopover title="Radius" rows onEscapeKeyDown={keepDesignPopoverWhileEditing}><Corners {...props} /></DesignPropertyPopover>
      </Popover>
    </div>
  );
}
