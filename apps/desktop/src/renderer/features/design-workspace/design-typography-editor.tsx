// ============================================
// COMPONENT: DesignTypographySection
// PURPOSE: Figma-grade type controls: family, weight, size, line height,
//          letter spacing, alignment, and a Type settings popover for the
//          long tail of CSS text properties
// USED IN: DesignStyleEditor
// ============================================

import React, { useContext, useEffect, useMemo, useRef, useState } from "react";
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  AlignTextMiddle,
  AlignTextBottom,
  AlignTextTop,
  ChevronDown,
  Italic,
  Plus,
  Settings2,
  Strikethrough,
  Underline,
} from "./design-icons";

import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
} from "../../shared/ui/primitives";
import { DesignColorField } from "./design-color-picker";
import {
  DesignCardContext,
  DesignCardRow,
  InspectorGroup,
  InspectorIconButton,
  InspectorSection,
  InspectorSegment,
  InspectorSegmented,
  InspectorSelect,
  keepDesignPopoverWhileEditing,
  focusDesignPopoverSurface,
  useDesignPopoverSide,
} from "./design-inspector-kit";
import { DesignPanelGroup, DesignPanelMark, DesignPanelRare, DesignPanelSwitch } from "./design-style-panel";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import { DESIGN_TYPOGRAPHY_PROPERTIES } from "./design-style-advanced";
import { readDesignComputedStyle } from "./design-style-values";
import {
  DesignStyleOriginLabelContext,
  designStyleTokenDisplay,
  useDesignStyleToken,
} from "./design-style-provenance";
import {
  DESIGN_MIXED_VALUE,
  designMixedSegment,
  designMixedSelect,
  designStyleMixed,
  designValuesMixed,
} from "./design-style-mixed";
import {
  designTextStyles,
  designTextStyleSummary,
  type DesignTextStyle,
  type DesignTokenType,
} from "./design-token-catalog";
import { useDesignTokenDetach, useDesignTokens } from "./design-token-context";
import { useDesignFieldOverlays } from "./design-field-overlays";
import { useDesignFieldOrigin } from "./design-field-origins";
import {
  DesignTokenDetachButton,
  DesignTokenPill,
  type DesignTokenListGroup,
} from "./design-token-picker";

type RenderField = (
  label: string,
  property: string,
  value: string,
  options?: DesignLayoutFieldOptions,
) => React.ReactNode;

interface DesignTypographySectionProps {
  details: DesignRuntimeNodeDetails;
  /** Every selected layer whose details are loaded, and how many are
   * selected; together they decide where a field reads Mixed. */
  selection?: readonly DesignRuntimeNodeDetails[];
  selectionCount?: number;
  textLayer: boolean;
  disabled?: boolean;
  isAuthored: (property: string) => boolean;
  renderField: RenderField;
  onPreview?: (styles: Record<string, string | null>) => void;
  onCancelPreview?: () => void;
  onCommit: (styles: Record<string, string | null>, label: string) => void;
}

export const DESIGN_FONT_WEIGHTS = [
  { value: "100", label: "Thin" },
  { value: "200", label: "Extra Light" },
  { value: "300", label: "Light" },
  { value: "400", label: "Regular" },
  { value: "500", label: "Medium" },
  { value: "600", label: "Semi Bold" },
  { value: "700", label: "Bold" },
  { value: "800", label: "Extra Bold" },
  { value: "900", label: "Black" },
] as const;

const COMMON_FONT_FAMILIES = [
  "system-ui",
  "Inter",
  "Helvetica Neue",
  "Arial",
  "Georgia",
  "Times New Roman",
  "ui-monospace",
  "Menlo",
] as const;

const GENERIC_FAMILIES = new Set([
  "serif",
  "sans-serif",
  "monospace",
  "cursive",
  "fantasy",
  "system-ui",
  "ui-serif",
  "ui-sans-serif",
  "ui-monospace",
  "ui-rounded",
  "math",
  "emoji",
  "fangsong",
]);

/** The families of a `font-family` stack, unquoted, in order. */
export function designFontFamilies(value: string): string[] {
  const families: string[] = [];
  let current = "";
  let quote = "";
  for (const character of value) {
    if (quote) {
      if (character === quote) quote = "";
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ",") {
      if (current.trim()) families.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  if (current.trim()) families.push(current.trim());
  return families;
}

function formatFamily(family: string): string {
  return GENERIC_FAMILIES.has(family.toLocaleLowerCase()) ||
    /^[A-Za-z][\w-]*$/.test(family)
    ? family
    : `"${family.replace(/"/g, '\\"')}"`;
}

/** Replace the primary family and keep the authored fallbacks behind it. */
export function designFontStackWithPrimary(
  stack: string,
  family: string,
): string {
  const next = family.trim();
  if (!next) return stack;
  if (next.includes(",")) return next;
  const tail = designFontFamilies(stack)
    .slice(1)
    .filter((entry) => entry.toLocaleLowerCase() !== next.toLocaleLowerCase());
  return [next, ...tail].map(formatFamily).join(", ");
}

export function FontFamilyField({
  value,
  placeholder,
  disabled,
  onCommit,
}: {
  value: string;
  placeholder?: string;
  disabled?: boolean;
  onCommit: (value: string) => void;
}) {
  const families = designFontFamilies(value);
  const primary = families[0] ?? "";
  const [draft, setDraft] = useState(primary);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipRef = useRef(false);
  const origin = useDesignFieldOrigin("font-family");

  useEffect(() => {
    if (document.activeElement !== inputRef.current) setDraft(primary);
  }, [primary]);

  const commit = (family: string) => {
    const next = designFontStackWithPrimary(value, family);
    if (next !== value && family.trim()) onCommit(next);
    else setDraft(primary);
  };

  const suggestions = [
    ...new Set([...families.slice(0, 1), ...COMMON_FONT_FAMILIES]),
  ];

  return (
    <div
      className="zd-field pr-0.5"
      data-design-font-family=""
      data-design-origin={origin.mark === "dimmed" ? "dimmed" : undefined}
      data-design-filter-property="font-family"
      data-design-filter-out={origin.hidden ? "" : undefined}
    >
      <input
        ref={inputRef}
        value={draft}
        disabled={disabled}
        spellCheck={false}
        autoComplete="off"
        aria-label="Font"
        placeholder={placeholder}
        className="pl-2"
        onChange={(event) => setDraft(event.currentTarget.value)}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={() => {
          if (skipRef.current) {
            skipRef.current = false;
            return;
          }
          if (draft !== primary) commit(draft);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          } else if (event.key === "Escape") {
            event.preventDefault();
            skipRef.current = true;
            setDraft(primary);
            event.currentTarget.blur();
          }
        }}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label="Font suggestions"
            className="zd-icon-button"
          >
            <ChevronDown />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-48">
          <DropdownMenuRadioGroup
            value={primary}
            onValueChange={(family) => {
              setDraft(family);
              commit(family);
            }}
          >
            {suggestions.map((family, index) => (
              <React.Fragment key={family}>
                {index === 1 && families.length > 0 ? (
                  <DropdownMenuSeparator />
                ) : null}
                <DropdownMenuRadioItem value={family}>
                  <span style={{ fontFamily: formatFamily(family) }}>
                    {family}
                  </span>
                </DropdownMenuRadioItem>
              </React.Fragment>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function normalizedAlign(value: string): string {
  if (value === "left") return "start";
  if (value === "right") return "end";
  return value || "start";
}

const ACROSS_TEXT = [
  { value: "start", label: "Align text left", icon: <AlignLeft /> },
  { value: "center", label: "Align text center", icon: <AlignCenter /> },
  { value: "end", label: "Align text right", icon: <AlignRight /> },
  { value: "justify", label: "Justify text", icon: <AlignJustify /> },
];
const DOWN_TEXT = [
  { value: "start", label: "Align text top", icon: <AlignTextTop /> },
  { value: "center", label: "Align text middle", icon: <AlignTextMiddle /> },
  { value: "end", label: "Align text bottom", icon: <AlignTextBottom /> },
];

/** A text layer's box places its lines with align-content, which Chromium
 * honours on block containers; in a flex or grid box it means something else. */
const BLOCK_TEXT_DISPLAYS = new Set(["block", "flow-root", "inline-block", "list-item"]);

function verticalAlign(value: string): "start" | "center" | "end" {
  if (value === "center" || value === "safe center") return "center";
  if (value === "end" || value === "flex-end") return "end";
  return "start";
}

export function DesignTypographySection({
  details,
  selection,
  selectionCount = 1,
  textLayer,
  disabled,
  isAuthored,
  renderField,
  onPreview,
  onCancelPreview,
  onCommit,
}: DesignTypographySectionProps) {
  const popoverSide = useDesignPopoverSide();
  const read = (property: string, fallback = "") =>
    readDesignComputedStyle(details.styles, property) || fallback;
  const mixed = (property: string) =>
    designStyleMixed(selection ?? [details], selectionCount, property);
  const textStyle = useDesignTextStyle(details, selection, selectionCount);
  // A text style's own parts read as values beside its pill, as drawn.
  const styledBy = new Set(textStyle.current ? designTextStyleProperties(textStyle.current) : []);
  const colorToken = useDesignStyleToken(details, "color");
  const weightOrigin = useDesignFieldOrigin("font-weight");
  const overlays = useDesignFieldOverlays();
  const verticalAlignable = textLayer && BLOCK_TEXT_DISPLAYS.has(read("display", "block"));
  const authoredTypography = DESIGN_TYPOGRAPHY_PROPERTIES.some((property) =>
    isAuthored(property),
  );
  const [expanded, setExpanded] = useState(false);
  const open = textLayer || authoredTypography || expanded;
  const [settingsOpen, setSettingsOpen] = useState(false);

  const choose = (property: string, label: string) => (value: string) => {
    const styles = { [property]: value };
    onPreview?.(styles);
    onCommit(styles, label);
  };

  // Popovers open beside the inspector, not over it: the whole section is the
  // anchor, so Type settings lands left of the panel at the section's top.
  return (
    <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
      <PopoverAnchor asChild>
        <div>
          <InspectorSection
            title="Typography"
            empty={!open}
            addable={{ id: "typography", onAdd: () => setExpanded(true) }}
            data-design-typography-section=""
            actions={
              open ? (
                <PopoverTrigger asChild>
                  <InspectorIconButton
                    label="Type settings"
                    disabled={disabled}
                  >
                    <Settings2 />
                  </InspectorIconButton>
                </PopoverTrigger>
              ) : (
                <InspectorIconButton
                  label="Add typography"
                  disabled={disabled}
                  onClick={() => setExpanded(true)}
                >
                  <Plus />
                </InspectorIconButton>
              )
            }
          >
            {open ? (
              <>
                <DesignTextStyleRow
                  textStyle={textStyle}
                  disabled={disabled}
                  onCommit={(styles) => {
                    onPreview?.(styles);
                    onCommit(styles, "text style");
                  }}
                />
                <FontFamilyField
                  value={mixed("font-family") ? "" : read("font-family")}
                  placeholder={mixed("font-family") ? "Mixed" : undefined}
                  disabled={disabled}
                  onCommit={(value) => choose("font-family", "font")(value)}
                />
                <div className="grid grid-cols-2 gap-2">
                  <InspectorSelect
                    label="Weight"
                    dimmed={weightOrigin.mark === "dimmed"}
                    filterProperty="font-weight"
                    filteredOut={weightOrigin.hidden}
                    {...designMixedSelect(
                      mixed("font-weight"),
                      read("font-weight", "400"),
                      DESIGN_FONT_WEIGHTS,
                    )}
                    disabled={disabled}
                    onChange={(next) => {
                      if (next !== DESIGN_MIXED_VALUE) choose("font-weight", "font weight")(next);
                    }}
                  />
                  {renderField("Size", "font-size", mixed("font-size") ? "" : read("font-size"), {
                    icon: "font-size",
                    mixed: mixed("font-size"),
                    tokenHidden: styledBy.has("font-size"),
                  })}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <InspectorGroup label="Line height">
                    {renderField(
                      "Line height",
                      "line-height",
                      mixed("line-height") ? "" : read("line-height"),
                      { icon: "line-height", mixed: mixed("line-height"), tokenHidden: styledBy.has("line-height") },
                    )}
                  </InspectorGroup>
                  <InspectorGroup label="Letter spacing">
                    {renderField(
                      "Letter spacing",
                      "letter-spacing",
                      mixed("letter-spacing") ? "" : read("letter-spacing"),
                      { icon: "letter-spacing", mixed: mixed("letter-spacing"), tokenHidden: styledBy.has("letter-spacing") },
                    )}
                  </InspectorGroup>
                </div>
                {/* Position's Align buttons move the layer; these place its
                    lines inside it, so their names say text. */}
                <InspectorGroup label="Alignment">
                  <div className={verticalAlignable ? "grid grid-cols-[minmax(0,4fr)_minmax(0,3fr)] gap-2" : undefined}>
                    <InspectorSegmented
                      label="Horizontal alignment"
                      value={designMixedSegment(mixed("text-align"), normalizedAlign(read("text-align", "start")))}
                      disabled={disabled}
                      options={ACROSS_TEXT}
                      onChange={choose("text-align", "text align")}
                    />
                    {verticalAlignable ? (
                      <InspectorSegmented
                        label="Vertical alignment"
                        value={designMixedSegment(mixed("align-content"), verticalAlign(read("align-content", "normal")))}
                        disabled={disabled}
                        options={DOWN_TEXT}
                        onChange={choose("align-content", "vertical alignment")}
                      />
                    ) : null}
                  </div>
                </InspectorGroup>
                {!textLayer ? (
                  <InspectorGroup label="Color">
                    <DesignColorField
                      value={read("color", "currentColor")}
                      label="Text color"
                      property="color"
                      disabled={disabled}
                      mixed={mixed("color")}
                      {...colorToken}
                      onPreview={(value) => onPreview?.({ color: value })}
                      onCancelPreview={onCancelPreview}
                      onCommit={(value) =>
                        onCommit({ color: value }, "text color")
                      }
                    />
                  </InspectorGroup>
                ) : null}
              </>
            ) : null}
          </InspectorSection>
        </div>
      </PopoverAnchor>
      {open ? (
        <PopoverContent
          data-design-popover=""
          onOpenAutoFocus={focusDesignPopoverSurface}
          side={popoverSide}
          align="start"
          sideOffset={8}
          padding="none"
          size="md"
          onEscapeKeyDown={keepDesignPopoverWhileEditing}
          // Portaled outside the panel, whose listener never sees these keys;
          // the panel's token picker for one of these fields keeps it open.
          onKeyDownCapture={overlays.fieldShortcut}
          onInteractOutside={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-design-token-picker]"))
              event.preventDefault();
          }}
        >
          <TypeSettings
            read={read}
            mixed={mixed}
            disabled={disabled}
            renderField={renderField}
            choose={choose}
          />
        </PopoverContent>
      ) : null}
    </Popover>
  );
}

const TEXT_ALIGNMENTS = [
  { value: "start", label: "Left" },
  { value: "center", label: "Center" },
  { value: "end", label: "Right" },
  { value: "justify", label: "Justify" },
] as const;

const CASES = [
  { value: "none", label: "As typed" },
  { value: "uppercase", label: "Upper case" },
  { value: "lowercase", label: "Lower case" },
  { value: "capitalize", label: "Title case" },
] as const;

/** The type rows of the small card; the full panel has all there are. */
export function DesignTypographyRows({
  details, selection, selectionCount = 1, textLayer, disabled, isAuthored, renderField, onPreview, onCancelPreview, onCommit,
}: Omit<DesignTypographySectionProps, "isAuthored"> & Partial<Pick<DesignTypographySectionProps, "isAuthored">>) {
  const panel = useContext(DesignCardContext) === "panel";
  const textStyle = useDesignTextStyle(details, selection, selectionCount);
  const colorToken = useDesignStyleToken(details, "color");
  const weightOrigin = useDesignFieldOrigin("font-weight");
  const read = (property: string, fallback = "") => readDesignComputedStyle(details.styles, property) || fallback;
  const mixed = (property: string) => designStyleMixed(selection ?? [details], selectionCount, property);
  const choose = (property: string, label: string) => (value: string) => {
    if (value === DESIGN_MIXED_VALUE) return;
    onPreview?.({ [property]: value });
    onCommit({ [property]: value }, label);
  };
  const write = (styles: Record<string, string | null>, label: string) => {
    onPreview?.(styles);
    onCommit(styles, label);
  };
  const lines = mixed("text-decoration-line") || mixed("text-decoration") ? []
    : read("text-decoration-line", read("text-decoration", "none")).split(/\s+/).filter((line) => line === "underline" || line === "line-through");
  const decorate = (line: string, on: boolean) => {
    const next = on ? [...lines, line] : lines.filter((own) => own !== line);
    write({ "text-decoration": next.join(" ") || "none" }, "decoration");
  };
  const setting = (property: keyof typeof TYPE_SELECTS) =>
    <TypeSelect property={property} mixed={mixed(property)} read={read} disabled={disabled} choose={choose} />;
  const number = (label: string, property: string, icon?: DesignLayoutFieldOptions["icon"]) =>
    renderField(label, property, mixed(property) ? "" : read(property), { compact: true, icon, mixed: mixed(property), ...(icon ? null : { shortLabel: "" }) });
  return (
    <>
      {panel ? <DesignTextStyleRow textStyle={textStyle} disabled={disabled} onCommit={(styles) => write(styles, "text style")} /> : null}
      <DesignCardRow label="Font">
        <FontFamilyField
          value={mixed("font-family") ? "" : read("font-family")}
          placeholder={mixed("font-family") ? "Mixed" : undefined}
          disabled={disabled}
          onCommit={choose("font-family", "font")}
        />
      </DesignCardRow>
      <DesignCardRow label="Size">
        <InspectorSelect
          label="Weight"
          dimmed={weightOrigin.mark === "dimmed"}
          filterProperty="font-weight"
          filteredOut={weightOrigin.hidden}
          {...designMixedSelect(mixed("font-weight"), read("font-weight", "400"), DESIGN_FONT_WEIGHTS)}
          disabled={disabled}
          onChange={choose("font-weight", "font weight")}
        />
        {number("Size", "font-size")}
      </DesignCardRow>
      <DesignCardRow label="Spacing">
        {number("Line height", "line-height", "line-height")}
        {number("Letter spacing", "letter-spacing", "letter-spacing")}
      </DesignCardRow>
      {panel ? (
        <>
          <DesignCardRow label="Align">
            <InspectorSegmented label="Horizontal alignment" value={designMixedSegment(mixed("text-align"), normalizedAlign(read("text-align", "start")))}
              disabled={disabled} options={ACROSS_TEXT} onChange={choose("text-align", "text align")} />
            {textLayer && BLOCK_TEXT_DISPLAYS.has(read("display", "block")) ? (
              <InspectorSegmented label="Vertical alignment" value={designMixedSegment(mixed("align-content"), verticalAlign(read("align-content", "normal")))}
                disabled={disabled} options={DOWN_TEXT} onChange={choose("align-content", "vertical alignment")} />
            ) : null}
          </DesignCardRow>
          <DesignCardRow label="Style">
            <div role="group" aria-label="Style" className="zd-segmented">
              {([
                ["Italic", Italic, !mixed("font-style") && read("font-style", "normal") !== "normal", (on: boolean) => write({ "font-style": on ? "italic" : "normal" }, "font style")],
                ["Underline", Underline, lines.includes("underline"), (on: boolean) => decorate("underline", on)],
                ["Strikethrough", Strikethrough, lines.includes("line-through"), (on: boolean) => decorate("line-through", on)],
              ] as const).map(([label, Icon, on, set]) => (
                <InspectorSegment key={label} label={label} tooltip={label} aria-pressed={on} disabled={disabled} onClick={() => set(!on)}><Icon /></InspectorSegment>
              ))}
            </div>
          </DesignCardRow>
          <DesignCardRow label="Case">
            <InspectorSelect label="Case" {...designMixedSelect<string>(mixed("text-transform"), read("text-transform", "none"), CASES)} disabled={disabled}
              onChange={choose("text-transform", "case")} />
          </DesignCardRow>
          <DesignCardRow label="Lines">{setting("text-wrap")}</DesignCardRow>
          <DesignPanelSwitch label="Cut with “…”" checked={read("text-overflow") === "ellipsis"} mixed={mixed("text-overflow")} disabled={disabled}
            onChange={(on) => write(designTextCutStyles(on, read), "text overflow")} />
          <DesignCardRow label="Color">
            <DesignColorField value={read("color", "currentColor")} label="Color" property="color" disabled={disabled} mixed={mixed("color")} {...colorToken}
              onPreview={(color) => onPreview?.({ color })} onCancelPreview={onCancelPreview} onCommit={(color) => onCommit({ color }, "text color")} />
          </DesignCardRow>
          <DesignPanelRare of="Text" used={isAuthored && [...TYPE_RARE, ...TYPE_RARE_NUMBERS.map(([, property]) => property)].some(isAuthored)}>
            {TYPE_RARE.map((property) => (
              <DesignCardRow key={property} label={TYPE_SELECTS[property].label}>{setting(property)}</DesignCardRow>
            ))}
            {TYPE_RARE_NUMBERS.map(([label, property, fallback]) => (
              <React.Fragment key={property}>
                {renderField(label, property, mixed(property) ? "" : read(property, fallback), { compact: true, row: true, mixed: mixed(property) })}
              </React.Fragment>
            ))}
          </DesignPanelRare>
        </>
      ) : (
        <>
          <DesignCardRow label="Align">
            <InspectorSelect
              label="Align"
              {...designMixedSelect(mixed("text-align"), normalizedAlign(read("text-align", "start")), TEXT_ALIGNMENTS)}
              disabled={disabled}
              onChange={choose("text-align", "text align")}
            />
          </DesignCardRow>
          <div className="zd-card-gap" />
        </>
      )}
    </>
  );
}

/** Text in the full panel. A layer without words of its own can still set how
 * the words inside it look, once it is asked to. */
export function DesignTypographyGroup(rows: DesignTypographySectionProps) {
  const [asked, setAsked] = useState(false);
  const open = rows.textLayer || asked || DESIGN_TYPOGRAPHY_PROPERTIES.some(rows.isAuthored);
  return (
    <DesignPanelGroup title="Text" data-design-typography-section=""
      actions={open ? undefined : <DesignPanelMark kind="add" label="Text" disabled={rows.disabled} onClick={() => setAsked(true)} />}>
      {open ? <DesignTypographyRows {...rows} /> : null}
    </DesignPanelGroup>
  );
}

/** Text cut at the end of its line with dots needs one line and a box that
 * hides the rest; without them nothing would be cut. Turned off, both go
 * again. */
export function designTextCutStyles(on: boolean, read: (property: string) => string): Record<string, string | null> {
  if (on) return { "text-overflow": "ellipsis", overflow: "hidden", "white-space": "nowrap" };
  return {
    "text-overflow": "clip",
    ...(read("overflow") === "hidden" ? { overflow: null } : {}),
    ...(read("white-space") === "nowrap" ? { "white-space": null } : {}),
  };
}

/** The CSS each part of a text style sets, beside its size. */
const TEXT_STYLE_PROPERTIES = [
  ["lineHeight", "line-height"],
  ["letterSpacing", "letter-spacing"],
  ["fontWeight", "font-weight"],
] as const;

/** Applying a text style: its size and each part it declares, as tokens. */
export function designTextStyleStyles(style: DesignTextStyle): Record<string, string> {
  const styles: Record<string, string> = { "font-size": `var(${style.name})` };
  for (const [part, property] of TEXT_STYLE_PROPERTIES) {
    const member = style[part];
    if (member) styles[property] = `var(${member.name})`;
  }
  return styles;
}

/** The directory's text styles and the one every selected layer's size
 * reads, if they share one. */
function useDesignTextStyle(
  details: DesignRuntimeNodeDetails,
  selection: readonly DesignRuntimeNodeDetails[] | undefined,
  selectionCount: number,
): { styles: readonly DesignTextStyle[]; current?: DesignTextStyle; mixed: boolean } {
  const catalog = useDesignTokens();
  const styles = useMemo(() => designTextStyles(catalog), [catalog]);
  const originLabel = useContext(DesignStyleOriginLabelContext);
  if (styles.length === 0 || !originLabel) return { styles, mixed: false };
  const nameOf = (node: DesignRuntimeNodeDetails) =>
    designStyleTokenDisplay(node, "font-size", originLabel)?.name ?? "";
  const mixed = designValuesMixed((selection ?? [details]).map(nameOf), selectionCount);
  const current = mixed ? undefined : styles.find((style) => style.name === nameOf(details));
  return { styles, current, mixed };
}

/** The properties a text style sets on the layer. */
function designTextStyleProperties(style: DesignTextStyle): string[] {
  return [
    "font-size",
    ...TEXT_STYLE_PROPERTIES.filter(([part]) => style[part]).map(([, property]) => property),
  ];
}

const NO_TOKEN_TYPES: readonly DesignTokenType[] = [];

/** Typography's Style row: the text style (`--text-<name>` and its parts)
 * the layer's size reads, as a pill; hidden when the directory has none. */
function DesignTextStyleRow({
  textStyle: { styles, current, mixed },
  disabled,
  onCommit,
}: {
  textStyle: ReturnType<typeof useDesignTextStyle>;
  disabled?: boolean;
  onCommit: (styles: Record<string, string | null>) => void;
}) {
  const calm = useContext(DesignCardContext);
  const detach = useDesignTokenDetach();
  const overlays = useDesignFieldOverlays();
  const rowRef = useRef<HTMLDivElement | null>(null);
  const rows = useMemo<DesignTokenListGroup[]>(
    () => [
      {
        key: "text-styles",
        label: "Text styles",
        rows: styles.map((style) => ({
          name: style.name,
          summary: designTextStyleSummary(style),
          glyph: "text" as const,
        })),
      },
    ],
    [styles],
  );
  if (styles.length === 0) return null;
  const label = "Text style";
  // The panel's one picker opens beside the row and keeps aria-expanded.
  const openPicker = (trigger: HTMLElement) => {
    if (!rowRef.current) return;
    overlays.openPicker({
      field: rowRef.current,
      label,
      accepts: NO_TOKEN_TYPES,
      rows,
      kind: "text",
      activeName: current?.name ?? null,
      trigger,
      onChoose: (name) => {
        const style = styles.find((candidate) => candidate.name === name);
        if (style) onCommit(designTextStyleStyles(style));
      },
    });
  };
  const trigger = {
    "aria-haspopup": "dialog" as const,
    "aria-expanded": false,
    "aria-keyshortcuts": "Alt+ArrowDown",
    onClick: (event: React.MouseEvent<HTMLButtonElement>) => openPicker(event.currentTarget),
    onKeyDown: (event: React.KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === "ArrowDown" && event.altKey) {
        event.preventDefault();
        openPicker(event.currentTarget);
      }
    },
  };
  const field = (
      <div
        ref={rowRef}
        data-design-text-style={current?.name ?? ""}
        className="group/design-field zd-field relative min-w-0 pr-0.5 pl-1"
      >
        {current ? (
          <DesignTokenPill
            label={label}
            token={{
              name: current.name,
              missing: false,
            }}
            disabled={disabled}
            className="mr-auto"
            {...trigger}
          />
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="compact"
            disabled={disabled}
            aria-label={`${label}: ${mixed ? "Mixed" : "none"}`}
            className="text-fg3 w-full justify-between font-normal"
            {...trigger}
          >
            {mixed ? "Mixed" : "None"}
            <ChevronDown aria-hidden="true" />
          </Button>
        )}
        {current && detach ? (
          <span className="zd-field-token-detach" data-design-token-action="hover">
            <DesignTokenDetachButton
              disabled={disabled}
              onDetach={() => detach(designTextStyleProperties(current))}
            />
          </span>
        ) : null}
      </div>
  );
  return calm ? <DesignCardRow label="Text style">{field}</DesignCardRow> : <InspectorGroup label="Style">{field}</InspectorGroup>;
}

function SettingRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid min-w-0 grid-cols-[72px_minmax(0,1fr)] items-center gap-2">
      <span className="zd-row-label">{label}</span>
      {children}
    </div>
  );
}

/** The type settings that are one choice of words. */
const TYPE_SELECTS = {
  "text-wrap": { label: "Line wrap", fallback: "wrap", change: "line wrap", options: [
    { value: "wrap", label: "Wrap" }, { value: "nowrap", label: "No wrap" }, { value: "balance", label: "Balance" },
    { value: "pretty", label: "Pretty" }, { value: "stable", label: "Stable" },
  ] },
  "white-space": { label: "White space", fallback: "normal", change: "wrap", options: [
    { value: "normal", label: "Normal" }, { value: "nowrap", label: "No wrap" }, { value: "pre-wrap", label: "Preserve" },
    { value: "break-spaces", label: "Break spaces" },
  ] },
  "word-break": { label: "Word break", fallback: "normal", change: "word break", options: [
    { value: "normal", label: "Normal" }, { value: "break-all", label: "Break all" }, { value: "keep-all", label: "Keep all" },
    { value: "break-word", label: "Break word" },
  ] },
  "-webkit-font-smoothing": { label: "Smoothing", fallback: "auto", change: "smoothing", options: [
    { value: "auto", label: "Auto" }, { value: "antialiased", label: "Antialiased" }, { value: "subpixel-antialiased", label: "Subpixel" },
  ] },
  "overflow-wrap": { label: "Long words", fallback: "normal", change: "long word wrapping", options: [
    { value: "normal", label: "Normal" }, { value: "break-word", label: "Break word" }, { value: "anywhere", label: "Anywhere" },
  ] },
  "vertical-align": { label: "Vertical", fallback: "baseline", change: "vertical alignment", options: [
    { value: "baseline", label: "Baseline" }, { value: "middle", label: "Middle" }, { value: "top", label: "Top" },
    { value: "bottom", label: "Bottom" }, { value: "text-top", label: "Text top" }, { value: "text-bottom", label: "Text bottom" },
    { value: "sub", label: "Subscript" }, { value: "super", label: "Superscript" },
  ] },
  "writing-mode": { label: "Writing", fallback: "horizontal-tb", change: "writing mode", options: [
    { value: "horizontal-tb", label: "Horizontal" }, { value: "vertical-rl", label: "Vertical right" },
    { value: "vertical-lr", label: "Vertical left" },
  ] },
  "hyphens": { label: "Hyphens", fallback: "manual", change: "hyphens", options: [
    { value: "none", label: "None" }, { value: "manual", label: "Manual" }, { value: "auto", label: "Auto" },
  ] },
} as const;

/** What the full panel keeps behind Rarely used. */
const TYPE_RARE = ["white-space", "word-break", "overflow-wrap", "hyphens", "vertical-align", "writing-mode", "-webkit-font-smoothing"] as const;
const TYPE_RARE_NUMBERS = [["Indent", "text-indent", "0px"], ["Word gap", "word-spacing", "0px"], ["Stretch", "font-stretch", "100%"]] as const;

/** A select over one property; Mixed while the selected layers differ. */
function TypeSelect({ property, mixed, read, disabled, choose }: {
  property: keyof typeof TYPE_SELECTS;
  mixed: boolean;
  read: (property: string, fallback?: string) => string;
  disabled?: boolean;
  choose: (property: string, label: string) => (value: string) => void;
}) {
  const { label, fallback, change, options } = TYPE_SELECTS[property];
  const choice = designMixedSelect<string>(mixed, read(property, fallback), options);
  return (
    <InspectorSelect label={label} value={choice.value} disabled={disabled} options={choice.options}
      onChange={(next) => next !== DESIGN_MIXED_VALUE && choose(property, change)(next)} />
  );
}

function TypeSettings({
  read,
  mixed,
  disabled,
  renderField,
  choose,
}: {
  read: (property: string, fallback?: string) => string;
  mixed: (property: string) => boolean;
  disabled?: boolean;
  renderField: RenderField;
  choose: (property: string, label: string) => (value: string) => void;
}) {
  const decoration = read(
    "text-decoration-line",
    read("text-decoration", "none"),
  ).split(/\s+/)[0]!;
  const select = (property: keyof typeof TYPE_SELECTS) => (
    <TypeSelect property={property} mixed={mixed(property)} read={read} disabled={disabled} choose={choose} />
  );
  return (
    <div className="zd-popover">
      <div className="zd-popover-header">
        <span className="zd-popover-title">Type settings</span>
      </div>
      <SettingRow label="Case">
        <InspectorSegmented
          label="Case"
          value={designMixedSegment(mixed("text-transform"), read("text-transform", "none"))}
          disabled={disabled}
          options={[
            { value: "none", label: "Original", icon: <span>–</span> },
            { value: "uppercase", label: "Uppercase", icon: <span>AB</span> },
            { value: "lowercase", label: "Lowercase", icon: <span>ab</span> },
            { value: "capitalize", label: "Capitalize", icon: <span>Ab</span> },
          ]}
          onChange={choose("text-transform", "case")}
        />
      </SettingRow>
      <SettingRow label="Wrap">
        {select("text-wrap")}
      </SettingRow>
      <SettingRow label="White space">
        {select("white-space")}
      </SettingRow>
      <SettingRow label="Truncation">
        <InspectorSegmented
          label="Text overflow"
          value={designMixedSegment(mixed("text-overflow"), read("text-overflow", "clip"))}
          disabled={disabled}
          options={[
            { value: "clip", label: "Clip" },
            { value: "ellipsis", label: "Ellipsis" },
          ]}
          onChange={choose("text-overflow", "text overflow")}
        />
      </SettingRow>
      <SettingRow label="Word break">
        {select("word-break")}
      </SettingRow>
      <SettingRow label="Indent">
        {renderField("Indent", "text-indent", read("text-indent", "0px"), {
          icon: "text-indent",
        })}
      </SettingRow>
      <SettingRow label="Smoothing">
        {select("-webkit-font-smoothing")}
      </SettingRow>
      <SettingRow label="Decoration">
        <InspectorSegmented
          label="Decoration"
          value={designMixedSegment(
            mixed("text-decoration-line") || mixed("text-decoration"),
            decoration,
          )}
          disabled={disabled}
          options={[
            { value: "none", label: "None", icon: <span>–</span> },
            { value: "underline", label: "Underline", icon: <Underline /> },
            {
              value: "line-through",
              label: "Strikethrough",
              icon: <Strikethrough />,
            },
          ]}
          onChange={choose("text-decoration", "decoration")}
        />
      </SettingRow>
      <SettingRow label="Style">
        <InspectorSegmented
          label="Font style"
          value={designMixedSegment(
            mixed("font-style"),
            read("font-style", "normal") === "normal" ? "normal" : "italic",
          )}
          disabled={disabled}
          options={[
            { value: "normal", label: "Regular" },
            { value: "italic", label: "Italic" },
          ]}
          onChange={choose("font-style", "font style")}
        />
      </SettingRow>
      <SettingRow label="Long words">
        {select("overflow-wrap")}
      </SettingRow>
      <SettingRow label="Vertical">
        {select("vertical-align")}
      </SettingRow>
      <SettingRow label="Writing">
        {select("writing-mode")}
      </SettingRow>
      <SettingRow label="Hyphens">
        {select("hyphens")}
      </SettingRow>
      <SettingRow label="Word gap">
        {renderField("Word gap", "word-spacing", read("word-spacing", "0px"), {
          icon: "word-spacing",
        })}
      </SettingRow>
      <SettingRow label="Stretch">
        {renderField("Stretch", "font-stretch", read("font-stretch", "100%"), {
          icon: "font-stretch",
        })}
      </SettingRow>
    </div>
  );
}
