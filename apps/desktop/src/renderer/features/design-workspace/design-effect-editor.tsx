// ============================================
// COMPONENT: DesignEffectsSection / DesignTransformSection
// PURPOSE: Figma-style effect rows (drop/inner shadow, layer/background blur)
//          and the transform popover, both over authored CSS
// USED IN: DesignStyleEditor
// ============================================

import React, { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Blur, Box, DropShadow, InnerShadow, Minus, Plus, RotateCcw, TextShadow } from "./design-icons";

import type { DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

import {
  Button,
  Popover,
  PopoverAnchor,
  PopoverTrigger,
} from "../../shared/ui/primitives";
import { OptionRangeRow, OptionRowLookProvider } from "../../shared/ui/primitives/option-row";
import { useDesignSectionHidden } from "./design-addable-sections";
import { DesignColorField } from "./design-color-picker";
import { DesignPanelAddRow, DesignPanelMark } from "./design-style-panel";
import {
  DesignCardContext,
  DesignCardRow,
  DesignPropertyPopover,
  InspectorIconButton,
  InspectorSection,
  InspectorSelect,
  keepDesignPopoverWhileEditing,
  InspectorPopoverAnchor,
  useDesignPopoverSide,
} from "./design-inspector-kit";
import {
  designBlurAdd,
  designEffectEntries,
  designEffectGroup,
  designEffectKindAvailable,
  designEffectLabel,
  designEffectsAdd,
  designEffectsChangeKind,
  designEffectsRemove,
  designEffectsUpdateBlur,
  designEffectsUpdateShadow,
  designRawEffectFilters,
  formatDesignTransform,
  parseDesignTransform,
  DESIGN_EFFECT_LIMIT,
  type DesignEffectEntry,
  type DesignEffectGroup,
  type DesignEffectKind,
  type DesignEffectsState,
  type DesignShadowValue,
  type DesignTransformValue,
} from "./design-effect-values";
import type { DesignLayoutFieldOptions } from "./design-layout-values";
import { readDesignComputedStyle, snapDesignNumberToStep } from "./design-style-values";
import { useDesignHistoryHandBack, useDesignHistoryStep } from "./use-design-history-step";
import { beginDesignPointerGesture } from "./design-pointer-gesture";

type RenderField = (
  label: string,
  property: string,
  value: string,
  options?: DesignLayoutFieldOptions,
) => React.ReactNode;

// --- NUMBER FIELD ---

/** A compact numeric field for popover-local values. The label scrubs; typed
 * text stays a draft until Enter or blur. */
export function EffectNumberField({
  label,
  name,
  value,
  step = 1,
  minimum,
  suffix,
  disabled,
  onPreview,
  onCancelPreview,
  onCommit,
}: {
  label: string;
  /** Accessible name when the visible label is a letter. */
  name?: string;
  value: number;
  step?: number;
  minimum?: number;
  suffix?: string;
  disabled?: boolean;
  onPreview?: (value: number) => void;
  onCancelPreview?: () => void;
  onCommit: (value: number) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [draft, setDraft] = useState(String(value));
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const dirtyRef = useRef(false);
  const skipCommitRef = useRef(false);
  const previewedRef = useRef(false);
  const focusBaselineRef = useRef(value);
  const historyStep = useDesignHistoryStep();
  const scrubCancelRef = useRef<(() => void) | null>(null);
  const scrubRef = useRef<{
    originX: number;
    startX: number;
    start: number;
    latest: number;
    distance: number;
    initialDraft: string;
    initialDirty: boolean;
    moved: boolean;
  } | null>(null);

  const setFieldDraft = (next: string) => {
    draftRef.current = next;
    setDraft(next);
  };

  useLayoutEffect(() => {
    if (scrubRef.current) return;
    // A focused field keeps its text, except after its own undo or redo, and
    // even then never over a draft the person has started.
    if (
      document.activeElement === inputRef.current &&
      (dirtyRef.current || !historyStep.handedBack())
    ) return;
    focusBaselineRef.current = value;
    dirtyRef.current = false;
    draftRef.current = String(value);
    setDraft(String(value));
  }, [historyStep, value]);

  useEffect(() => () => scrubCancelRef.current?.(), []);
  useEffect(() => {
    if (disabled) scrubCancelRef.current?.();
  }, [disabled]);

  const clampValue = (next: number) =>
    Math.round(
      (minimum === undefined ? next : Math.max(minimum, next)) * 1_000,
    ) / 1_000;

  const commitDraft = () => {
    if (skipCommitRef.current) {
      skipCommitRef.current = false;
      return;
    }
    const previewed = previewedRef.current;
    previewedRef.current = false;
    const dirty = dirtyRef.current;
    dirtyRef.current = false;
    const parsed = Number(draftRef.current);
    if (!dirty || !draftRef.current.trim() || !Number.isFinite(parsed)) {
      focusBaselineRef.current = value;
      setFieldDraft(String(value));
      if (previewed) onCancelPreview?.();
      return;
    }
    const next = clampValue(parsed);
    setFieldDraft(String(next));
    if (next !== focusBaselineRef.current) {
      focusBaselineRef.current = next;
      onCommit(next);
    }
    else if (previewed) onCancelPreview?.();
  };

  return (
    <div className="zd-field">
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled}
        aria-label={`Scrub ${name ?? label}`}
        className="zd-field-label zd-field-scrub w-6 cursor-ew-resize"
        onPointerDown={(event) => {
          if (disabled || event.button !== 0 || !event.isPrimary) return;
          scrubCancelRef.current?.();
          event.preventDefault();
          const parsed = Number(draftRef.current);
          const start = draftRef.current.trim() && Number.isFinite(parsed)
            ? clampValue(parsed)
            : value;
          const scrub = {
            originX: event.clientX,
            startX: event.clientX,
            start,
            latest: start,
            distance: 0,
            initialDraft: draftRef.current,
            initialDirty: dirtyRef.current,
            moved: false,
          };
          scrubRef.current = scrub;
          const restore = () => {
            scrubRef.current = null;
            scrubCancelRef.current = null;
            dirtyRef.current = scrub.initialDirty;
            setFieldDraft(scrub.initialDraft);
            if (previewedRef.current) onCancelPreview?.();
            previewedRef.current = false;
          };
          scrubCancelRef.current = beginDesignPointerGesture({
            target: event.currentTarget,
            pointerId: event.pointerId,
            cursor: "ew-resize",
            onMove: (pointerEvent) => {
              if (!scrub.moved && Math.abs(pointerEvent.clientX - scrub.originX) < 3)
                return;
              scrub.moved = true;
              // Two pointer pixels per step, snapped so an odd pixel distance
              // leaves no half step in the value.
              scrub.distance += ((pointerEvent.clientX - scrub.startX) / 2) * step * (pointerEvent.shiftKey ? 10 : 1);
              scrub.startX = pointerEvent.clientX;
              const next = clampValue(snapDesignNumberToStep(scrub.start + scrub.distance, step));
              if (next === scrub.latest) return;
              scrub.latest = next;
              setFieldDraft(String(next));
              previewedRef.current = true;
              onPreview?.(next);
            },
            onFinish: () => {
              if (!scrub.moved || scrub.distance === 0 || scrub.latest === scrub.start) {
                restore();
                return;
              }
              scrubRef.current = null;
              scrubCancelRef.current = null;
              previewedRef.current = false;
              dirtyRef.current = false;
              focusBaselineRef.current = scrub.latest;
              onCommit(scrub.latest);
            },
            onCancel: restore,
          });
        }}
      >
        {label}
      </button>
      <input
        ref={inputRef}
        inputMode="decimal"
        value={draft}
        data-design-draft={draft === String(value) ? "clean" : "dirty"}
        disabled={disabled}
        aria-label={name ?? label}
        className={suffix ? "pr-1" : "pr-2"}
        onFocus={() => {
          historyStep.drop();
          focusBaselineRef.current = value;
          dirtyRef.current = false;
          skipCommitRef.current = false;
        }}
        onChange={(event) => {
          historyStep.drop();
          dirtyRef.current = true;
          setFieldDraft(event.currentTarget.value);
        }}
        onBlur={commitDraft}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.currentTarget.blur();
          }
          else if (event.key === "Escape") {
            event.preventDefault();
            skipCommitRef.current = true;
            dirtyRef.current = false;
            setFieldDraft(String(focusBaselineRef.current));
            if (previewedRef.current) onCancelPreview?.();
            previewedRef.current = false;
            event.currentTarget.blur();
          } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
            event.preventDefault();
            const parsed = Number(draftRef.current);
            const next = clampValue(
              snapDesignNumberToStep(
                (Number.isFinite(parsed) ? parsed : value) +
                  (event.key === "ArrowUp" ? step : -step) *
                    (event.shiftKey ? 10 : 1),
                step,
              ),
            );
            dirtyRef.current = true;
            setFieldDraft(String(next));
          }
        }}
      />
      {suffix ? <span className="zd-field-suffix">{suffix}</span> : null}
    </div>
  );
}

// --- EFFECTS ---

const EFFECT_KINDS: readonly { value: DesignEffectKind; label: string }[] = [
  { value: "drop-shadow", label: "Drop shadow" },
  { value: "inner-shadow", label: "Inner shadow" },
  { value: "layer-blur", label: "Layer blur" },
  { value: "background-blur", label: "Background blur" },
];

interface DesignEffectsSectionProps {
  /** Shadows and blurs are two sections over the same effect properties. */
  group: DesignEffectGroup;
  /** One row of the small card per effect, and none without one. */
  card?: boolean;
  details: DesignRuntimeNodeDetails;
  textLayer: boolean;
  disabled?: boolean;
  isAuthored: (property: string) => boolean;
  renderField: RenderField;
  onPreview?: (styles: Record<string, string | null>) => void;
  onCancelPreview?: () => void;
  onCommit: (styles: Record<string, string | null>, label: string) => void;
}

export function DesignEffectsSection({
  group,
  card = false,
  details,
  textLayer,
  disabled,
  isAuthored,
  renderField,
  onPreview,
  onCancelPreview,
  onCommit,
}: DesignEffectsSectionProps) {
  const read = (property: string, fallback = "none") =>
    readDesignComputedStyle(details.styles, property) || fallback;
  const state: DesignEffectsState = {
    boxShadow: read("box-shadow"),
    textShadow: read("text-shadow"),
    filter: read("filter"),
    backdropFilter: read("backdrop-filter"),
  };
  const allEntries = designEffectEntries(state, textLayer);
  const entries = allEntries.filter((entry) => designEffectGroup(entry.kind) === group);
  const allRaw = designRawEffectFilters(state);
  const raw = group === "shadow"
    ? { ...allRaw, filter: false, backdropFilter: false }
    : { ...allRaw, boxShadow: false, textShadow: false };
  const empty =
    entries.length === 0 &&
    !raw.boxShadow &&
    !raw.textShadow &&
    !raw.filter &&
    !raw.backdropFilter;
  const title = group === "shadow" ? "Shadow" : "Blur";
  const addStyles = () =>
    group === "shadow" ? designEffectsAdd(state, textLayer) : designBlurAdd(state);
  // A raw shadow list cannot take a structured shadow without rewriting it;
  // the effect limit counts shadows and blurs together.
  const addBlocked =
    allEntries.length >= DESIGN_EFFECT_LIMIT ||
    (group === "shadow"
      ? textLayer ? allRaw.textShadow : allRaw.boxShadow
      : addStyles() === null);

  /** A property the element no longer needs is removed where it was
   * authored instead of being pinned to an explicit `none`. */
  const settle = (styles: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(styles).map(([property, value]) => [
        property,
        value === "none" && isAuthored(property) ? null : value,
      ]),
    );

  const addNew = (styles: Record<string, string> | null) => {
    if (!styles) return;
    onPreview?.(styles);
    onCommit(styles, title.toLocaleLowerCase());
  };
  const add = () => addNew(addStyles());

  const panel = useContext(DesignCardContext) === "panel";
  useDesignSectionHidden(card && !addBlocked ? { id: group, written: true, onAdd: add } : undefined, empty, title);

  if (card) {
    return (
      <>
        {entries.map((entry) => (
          <EffectRow key={entry.id} card group={group} entry={entry} state={state} textLayer={textLayer} disabled={disabled}
            onPreview={onPreview} onCancelPreview={onCancelPreview} onCommit={(styles, label) => onCommit(settle(styles), label)} />
        ))}
        {(group === "shadow" ? [["Shadow", "box-shadow", raw.boxShadow, state.boxShadow], ["Text shadow", "text-shadow", raw.textShadow, state.textShadow]] as const
          : [["Filter", "filter", raw.filter, state.filter], ["Backdrop", "backdrop-filter", raw.backdropFilter, state.backdropFilter]] as const)
          .map(([label, property, shown, value]) => !shown ? null : panel ? (
            <DesignCardRow key={property} label={label}>
              {renderField(label, property, value, { shortLabel: "", compact: true })}
              <DesignPanelMark kind="remove" label={label} disabled={disabled} onClick={() => onCommit(settle({ [property]: "none" }), label.toLocaleLowerCase())} />
            </DesignCardRow>
          ) : <React.Fragment key={property}>{renderField(label, property, value, { row: true })}</React.Fragment>)}
        {!panel ? null : group === "shadow" ? addBlocked ? null : (
          <DesignPanelAddRow key={empty ? "first" : "next"} label={empty ? "Drop shadow" : "Another shadow"} disabled={disabled} onAdd={add} />
        ) : (
          <>
            {state.filter === "none" ? <DesignPanelAddRow label="Layer blur" disabled={disabled} onAdd={() => addNew(designBlurAdd({ ...state, backdropFilter: "none" }))} /> : null}
            {state.backdropFilter === "none" ? <DesignPanelAddRow label="Background blur" disabled={disabled} onAdd={() => addNew(designBlurAdd({ ...state, filter: state.filter === "none" ? "blur(0px)" : state.filter }))} /> : null}
          </>
        )}
      </>
    );
  }
  return (
    <InspectorSection
      title={title}
      empty={empty}
      data-design-effects-section=""
      data-design-effect-group={group}
      actions={
        <InspectorIconButton
          label={`Add ${title.toLocaleLowerCase()}`}
          disabled={disabled || addBlocked}
          onClick={add}
        >
          <Plus />
        </InspectorIconButton>
      }
    >
      {entries.map((entry) => (
        <EffectRow
          key={entry.id}
          group={group}
          entry={entry}
          state={state}
          textLayer={textLayer}
          disabled={disabled}
          onPreview={onPreview}
          onCancelPreview={onCancelPreview}
          onCommit={(styles, label) => onCommit(settle(styles), label)}
        />
      ))}
      {raw.boxShadow ? (
        <RawEffectRow
          label="Shadow"
          property="box-shadow"
          value={state.boxShadow}
          disabled={disabled}
          renderField={renderField}
          onRemove={() => onCommit(settle({ "box-shadow": "none" }), "shadow")}
        />
      ) : null}
      {raw.textShadow ? (
        <RawEffectRow
          label="Text shadow"
          property="text-shadow"
          value={state.textShadow}
          disabled={disabled}
          renderField={renderField}
          onRemove={() =>
            onCommit(settle({ "text-shadow": "none" }), "text shadow")
          }
        />
      ) : null}
      {raw.filter ? (
        <RawEffectRow
          label="Filter"
          property="filter"
          value={state.filter}
          disabled={disabled}
          renderField={renderField}
          onRemove={() => onCommit(settle({ filter: "none" }), "filter")}
        />
      ) : null}
      {raw.backdropFilter ? (
        <RawEffectRow
          label="Backdrop"
          property="backdrop-filter"
          value={state.backdropFilter}
          disabled={disabled}
          renderField={renderField}
          onRemove={() =>
            onCommit(settle({ "backdrop-filter": "none" }), "backdrop filter")
          }
        />
      ) : null}
    </InspectorSection>
  );
}

function RawEffectRow({
  label,
  property,
  value,
  disabled,
  renderField,
  onRemove,
}: {
  label: string;
  property: string;
  value: string;
  disabled?: boolean;
  renderField: RenderField;
  onRemove: () => void;
}) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_24px] items-center gap-1">
      {renderField(label, property, value)}
      <InspectorIconButton
        label={`Remove ${label.toLocaleLowerCase()}`}
        disabled={disabled}
        onClick={onRemove}
      >
        <Minus />
      </InspectorIconButton>
    </div>
  );
}

function EffectRow({
  card = false,
  group,
  entry,
  state,
  textLayer,
  disabled,
  onPreview,
  onCancelPreview,
  onCommit,
}: {
  card?: boolean;
  group: DesignEffectGroup;
  entry: DesignEffectEntry;
  state: DesignEffectsState;
  textLayer: boolean;
  disabled?: boolean;
  onPreview?: (styles: Record<string, string | null>) => void;
  onCancelPreview?: () => void;
  onCommit: (styles: Record<string, string>, label: string) => void;
}) {
  const panel = useContext(DesignCardContext) === "panel";
  const [open, setOpen] = useState(false);
  const label = designEffectLabel(entry, textLayer);
  const EffectIcon = entry.kind === "inner-shadow" ? InnerShadow : entry.kind !== "drop-shadow" ? Blur
    : entry.property === "text-shadow" ? TextShadow : DropShadow;
  // A row changes kind only within its own section.
  const kinds =
    entry.property === "text-shadow" && !textLayer
      ? [{ value: "drop-shadow" as const, label: "Text shadow" }]
      : EFFECT_KINDS.filter((kind) => designEffectGroup(kind.value) === group);
  const blur = entry.kind === "layer-blur" || entry.kind === "background-blur";

  const previewShadow = (shadow: DesignShadowValue) =>
    onPreview?.(designEffectsUpdateShadow(state, entry, shadow));
  const commitShadow = (shadow: DesignShadowValue) =>
    onCommit(designEffectsUpdateShadow(state, entry, shadow), label);

  const remove = () => {
    const styles = designEffectsRemove(state, entry);
    onPreview?.(styles);
    onCommit(styles, label);
  };
  const kindSelect = (
    <InspectorSelect
      label={`${label} type`}
      value={entry.kind}
      disabled={disabled || kinds.length === 1}
      options={kinds.map((kind) => ({
        ...kind,
        disabled: !designEffectKindAvailable(state, entry, kind.value),
      }))}
      onChange={(kind) => {
        if (!designEffectKindAvailable(state, entry, kind)) return;
        const styles = designEffectsChangeKind(state, entry, kind, textLayer);
        if (Object.keys(styles).length === 0) return;
        onPreview?.(styles);
        onCommit(styles, "effect type");
      }}
    />
  );

  const editor = (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {card ? (
          <Button variant="ghost" size="compact" className="zd-field zd-card-word" disabled={disabled} aria-label={`Edit ${label.toLocaleLowerCase()}`}>
            {entry.shadow ? `${entry.shadow.blur}` : `${entry.radius ?? 0}`}
          </Button>
        ) : (
          <InspectorIconButton
            label={`Edit ${label.toLocaleLowerCase()}`}
            tooltip={`${label} settings`}
            disabled={disabled}
          >
            <EffectIcon />
          </InspectorIconButton>
        )}
      </PopoverTrigger>
      <InspectorPopoverAnchor />
      <DesignPropertyPopover
        title={label}
        className="w-60"
        disabled={disabled}
        rows
        onRemove={remove}
        onEscapeKeyDown={(event) => {
          if (keepDesignPopoverWhileEditing(event)) return;
          onCancelPreview?.();
        }}
      >
        {card && kinds.length > 1 ? <DesignCardRow label="Type">{kindSelect}</DesignCardRow> : null}
        {blur && card ? (
          <EffectRangeRow label="Blur" name={`${label} radius`} value={entry.radius ?? 0} ends={EFFECT_ENDS.blur} floor={0} disabled={disabled}
            onPreview={(radius) => onPreview?.(designEffectsUpdateBlur(entry, radius))} onCancelPreview={onCancelPreview}
            onCommit={(radius) => onCommit(designEffectsUpdateBlur(entry, radius), label)} />
        ) : blur ? (
          <EffectNumberField
            label="B"
            name={`${label} radius`}
            value={entry.radius ?? 0}
            minimum={0}
            suffix="px"
            disabled={disabled}
            onCancelPreview={onCancelPreview}
            onPreview={(radius) =>
              onPreview?.(designEffectsUpdateBlur(entry, radius))
            }
            onCommit={(radius) =>
              onCommit(designEffectsUpdateBlur(entry, radius), label)
            }
          />
        ) : entry.shadow ? (
          <ShadowSettings
            card={card}
            label={label}
            shadow={entry.shadow}
            spread={entry.property === "box-shadow"}
            disabled={disabled}
            onPreview={previewShadow}
            onCancelPreview={onCancelPreview}
            onCommit={commitShadow}
          />
        ) : null}
      </DesignPropertyPopover>
    </Popover>
  );
  if (card) return (
    <DesignCardRow label={label} data-design-effect={entry.kind}>
      {editor}
      {panel ? <DesignPanelMark kind="remove" label={label} disabled={disabled} onClick={remove} /> : null}
    </DesignCardRow>
  );

  return (
    <div
      className="relative grid grid-cols-[24px_minmax(0,1fr)_auto] items-center gap-1"
      data-design-effect={entry.kind}
    >
      {editor}
      {kindSelect}
      <div className="flex items-center">
        <InspectorIconButton
          label={`Remove ${label.toLocaleLowerCase()}`}
          disabled={disabled}
          onClick={remove}
        >
          <Minus />
        </InspectorIconButton>
      </div>
    </div>
  );
}

/** Where the sliders of an effect end; a typed number may go past them. */
const EFFECT_ENDS = { x: [-100, 100], y: [-100, 100], blur: [0, 100], spread: [-50, 50] } as const;

/** An effect's number as a row of the style card. */
function EffectRangeRow({ label, name, value, ends: [min, max], floor, disabled, onPreview, onCancelPreview, onCommit }: {
  label: string; name: string; value: number; ends: readonly [number, number]; floor?: number; disabled?: boolean;
  onPreview: (value: number) => void; onCancelPreview?: () => void; onCommit: (value: number) => void;
}) {
  return (
    <OptionRowLookProvider value="quiet">
      <OptionRangeRow label={label} name={name} value={value} min={Math.min(min, value)} max={Math.max(max, value)} step={1} unit="px" openEnded
        disabled={disabled} onPreview={onPreview} onCancel={onCancelPreview}
        onCommit={(next) => onCommit(floor === undefined ? next : Math.max(floor, next))} />
    </OptionRowLookProvider>
  );
}

function ShadowSettings({
  card = false,
  label,
  shadow,
  spread,
  disabled,
  onPreview,
  onCancelPreview,
  onCommit,
}: {
  /** As rows of the style card. */
  card?: boolean;
  label: string;
  shadow: DesignShadowValue;
  spread: boolean;
  disabled?: boolean;
  onPreview: (shadow: DesignShadowValue) => void;
  onCancelPreview?: () => void;
  onCommit: (shadow: DesignShadowValue) => void;
}) {
  // Successive edits build on this popover's own latest shadow; the confirmed
  // value can lag behind a pending save.
  const [draft, setDraft] = useState(shadow);
  const draftRef = useRef(shadow);
  const { inset, x, y, blur, spread: spreadValue, color } = shadow;
  useEffect(() => {
    const confirmed = { inset, x, y, blur, spread: spreadValue, color };
    draftRef.current = confirmed;
    setDraft(confirmed);
  }, [inset, x, y, blur, spreadValue, color]);
  const commit = (next: DesignShadowValue) => {
    draftRef.current = next;
    setDraft(next);
    onCommit(next);
  };
  const preview = (next: DesignShadowValue) => onPreview(next);
  const field = (
    key: "x" | "y" | "blur" | "spread",
    letter: string,
    name: string,
    minimum?: number,
  ) => (
    <EffectNumberField
      label={letter}
      name={`${label} ${name}`}
      value={draft[key]}
      minimum={minimum}
      disabled={disabled}
      onPreview={(value) => preview({ ...draftRef.current, [key]: value })}
      onCancelPreview={onCancelPreview}
      onCommit={(value) => commit({ ...draftRef.current, [key]: value })}
    />
  );
  const colorField = (
    <DesignColorField
      value={draft.color}
      label={`${label} color`}
      disabled={disabled}
      // The shadow rows compose this color into one value they parse back.
      tokenPicker={false}
      onPreview={(next) => preview({ ...draftRef.current, color: next })}
      onCancelPreview={onCancelPreview}
      onCommit={(next) => commit({ ...draftRef.current, color: next })}
    />
  );
  if (card) {
    const row = (key: keyof typeof EFFECT_ENDS, name: string, floor?: number) => (
      <EffectRangeRow label={name} name={`${label} ${name.toLocaleLowerCase()}`} value={draft[key]} ends={EFFECT_ENDS[key]} floor={floor} disabled={disabled}
        onPreview={(value) => preview({ ...draftRef.current, [key]: value })} onCancelPreview={onCancelPreview}
        onCommit={(value) => commit({ ...draftRef.current, [key]: value })} />
    );
    return (
      <>
        <DesignCardRow label="Color">{colorField}</DesignCardRow>
        {row("x", "X")}
        {row("y", "Y")}
        {row("blur", "Blur", 0)}
        {spread ? row("spread", "Spread") : null}
      </>
    );
  }
  return (
    <>
      <div className="grid grid-cols-2 gap-2">
        {field("x", "X", "X")}
        {field("y", "Y", "Y")}
        {field("blur", "B", "blur", 0)}
        {spread ? field("spread", "S", "spread") : null}
      </div>
      {colorField}
    </>
  );
}

// --- TRANSFORM ---

interface DesignTransformSectionProps {
  details: DesignRuntimeNodeDetails;
  /** Live transform while a canvas gesture streams it; else confirmed CSS. */
  value: string;
  disabled?: boolean;
  isAuthored: (property: string) => boolean;
  renderField: RenderField;
  onPreview?: (styles: Record<string, string | null>) => void;
  onCancelPreview?: () => void;
  onCommit: (styles: Record<string, string | null>, label: string) => void;
}

export function DesignTransformSection({
  details,
  value,
  disabled,
  isAuthored,
  renderField,
  onPreview,
  onCancelPreview,
  onCommit,
}: DesignTransformSectionProps) {
  const transform = value || "none";
  const empty = transform === "none";
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const calm = useContext(DesignCardContext);
  const remove = () => onCommit({ transform: isAuthored("transform") ? null : "none" }, "transform");
  // One popover, anchored to the whole section, serves both the header `+`
  // and the summary row. Adding the first transform turns the section from
  // empty to populated without remounting (and closing) the open editor.
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverAnchor asChild>
        {calm ? (
          <div ref={anchorRef} data-design-transform-section="">
            {empty && !open ? <DesignPanelAddRow label="Transform" disabled={disabled} onAdd={() => setOpen(true)} /> : (
              <DesignCardRow label="Transform">
                <Button variant="ghost" size="compact" className="zd-field zd-card-word min-w-0 shrink" disabled={disabled} aria-label="Edit transform"
                  aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
                  <span className="truncate">{empty ? "None" : transform}</span>
                </Button>
                {empty ? null : <DesignPanelMark kind="remove" label="Transform" disabled={disabled} onClick={remove} />}
              </DesignCardRow>
            )}
          </div>
        ) : (
        <div ref={anchorRef}>
          <InspectorSection
            title="Transform"
            empty={empty}
            addable={{ id: "transform", onAdd: () => setOpen(true) }}
            data-design-transform-section=""
            actions={
              empty ? (
                <InspectorIconButton
                  label="Edit transform"
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  disabled={disabled}
                  onClick={() => setOpen(true)}
                >
                  <Plus />
                </InspectorIconButton>
              ) : null
            }
          >
            <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1">
              <button
                type="button"
                disabled={disabled}
                aria-label="Edit transform"
                aria-haspopup="dialog"
                aria-expanded={open}
                className="zd-field w-full min-w-0 gap-2 px-2 text-left disabled:opacity-50"
                onClick={() => setOpen(true)}
              >
                <Box className="text-fg3 size-3.5 shrink-0" />
                <span className="text-fg1 min-w-0 flex-1 truncate">
                  {transform}
                </span>
              </button>
              <div className="flex items-center">
                <InspectorIconButton
                  label="Remove transform"
                  disabled={disabled}
                  onClick={remove}
                >
                  <Minus />
                </InspectorIconButton>
              </div>
            </div>
          </InspectorSection>
        </div>
        )}
      </PopoverAnchor>
      <DesignTransformEditor
        open={open}
        value={transform}
        disabled={disabled}
        details={details}
        renderField={renderField}
        anchorRef={anchorRef}
        onPreview={(next) => onPreview?.({ transform: next })}
        onCancelPreview={onCancelPreview}
        onCommit={(next) => onCommit({ transform: next }, "transform")}
      />
    </Popover>
  );
}

function DesignTransformEditor({
  open,
  value,
  disabled,
  details,
  renderField,
  anchorRef,
  onPreview,
  onCancelPreview,
  onCommit,
}: {
  open: boolean;
  value: string;
  disabled?: boolean;
  details?: DesignRuntimeNodeDetails;
  renderField?: RenderField;
  anchorRef: React.RefObject<HTMLDivElement | null>;
  onPreview?: (value: string) => void;
  onCancelPreview?: () => void;
  onCommit: (value: string) => void;
}) {
  const popoverSide = useDesignPopoverSide();
  const calm = useContext(DesignCardContext);
  const [transform, setTransform] = useState(() => parseDesignTransform(value));
  const [rawTransform, setRawTransform] = useState(value || "none");
  const skipRawCommitRef = useRef(false);
  /** The last transform this popover wrote, for reverting a field draft. */
  const committedRef = useRef(value || "none");
  const { step: historyStep, revision: historyRevision } = useDesignHistoryHandBack();

  // Each opening starts a draft of its own.
  useEffect(() => historyStep.drop(), [historyStep, open]);
  // An open editor owns its draft: it adopts a confirmed value only while
  // closed, or when that value is what the person's own undo or redo left.
  useEffect(() => {
    if (open && !historyStep.handedBack()) return;
    skipRawCommitRef.current = false;
    committedRef.current = value || "none";
    setTransform(parseDesignTransform(value));
    setRawTransform(value || "none");
  }, [historyRevision, historyStep, open, value]);

  const update = (patch: Partial<DesignTransformValue>) => {
    const next = { ...transform, ...patch };
    const formatted = formatDesignTransform(next);
    historyStep.drop();
    setTransform(next);
    setRawTransform(formatted);
    onPreview?.(formatted);
    return next;
  };
  const commit = (next = transform) => {
    const formatted = formatDesignTransform(next);
    historyStep.drop();
    committedRef.current = formatted;
    setRawTransform(formatted);
    onCommit(formatted);
  };
  const commitRawTransform = () => {
    if (skipRawCommitRef.current) {
      skipRawCommitRef.current = false;
      return;
    }
    const next = rawTransform.trim() || "none";
    setRawTransform(next);
    setTransform(parseDesignTransform(next));
    if (next !== committedRef.current) {
      committedRef.current = next;
      onCommit(next);
    }
  };

  const fields: Array<{
    label: string;
    name: string;
    key: "x" | "y" | "rotate" | "scaleX" | "scaleY" | "skewX" | "skewY";
    step?: number;
  }> = [
    { label: "X", name: "Translate X", key: "x" },
    { label: "Y", name: "Translate Y", key: "y" },
    { label: "SX", name: "Scale X", key: "scaleX", step: 0.05 },
    { label: "SY", name: "Scale Y", key: "scaleY", step: 0.05 },
    { label: "KX", name: "Skew X", key: "skewX" },
    { label: "KY", name: "Skew Y", key: "skewY" },
    { label: "R", name: "Rotate", key: "rotate" },
  ];
  const read = (property: string, fallback: string) =>
    details
      ? readDesignComputedStyle(details.styles, property) || fallback
      : fallback;

  const number = (field: (typeof fields)[number], label = field.label) => (
    <EffectNumberField
      key={field.key}
      label={label}
      name={field.name}
      value={transform[field.key]}
      step={field.step}
      disabled={disabled || transform.raw !== undefined}
      onPreview={(nextValue) => update({ [field.key]: nextValue })}
      onCancelPreview={() => {
        setTransform(parseDesignTransform(committedRef.current));
        setRawTransform(committedRef.current);
        onCancelPreview?.();
      }}
      onCommit={(nextValue) =>
        commit(update({ [field.key]: nextValue }))
      }
    />
  );
  const rawInput = (
  <input
    value={rawTransform}
    spellCheck={false}
    className="pr-2"
    aria-label="Transform CSS value"
    onChange={(event) => {
      // Raw CSS is a draft until Enter or blur: a half-typed
      // `rotate(1` is not a transform, and applying every keystroke
      // reflowed the element through every intermediate state.
      const next = event.currentTarget.value;
      historyStep.drop();
      setRawTransform(next);
      setTransform(parseDesignTransform(next));
    }}
    onBlur={commitRawTransform}
    onKeyDown={(event) => {
      if (event.key === "Enter") event.currentTarget.blur();
      else if (event.key === "Escape") {
        event.preventDefault();
        skipRawCommitRef.current = true;
        setRawTransform(committedRef.current);
        setTransform(parseDesignTransform(committedRef.current));
        event.currentTarget.blur();
      }
    }}
  />
  );

  return (
    <DesignPropertyPopover
      title="Transform"
      side={popoverSide}
      size="sm"
      rows
      opener={() => anchorRef.current}
      actions={
        <InspectorIconButton
          label="Reset transform"
          tooltip="Reset transform"
          onClick={() => {
            const next = parseDesignTransform("none");
            setTransform(next);
            setRawTransform("none");
            commit(next);
          }}
        >
          <RotateCcw />
        </InspectorIconButton>
      }
      onInteractOutside={(event) => {
        // The section's own triggers reopen rather than toggle the editor.
        if (
          event.target instanceof Node &&
          anchorRef.current?.contains(event.target)
        )
          event.preventDefault();
      }}
      onEscapeKeyDown={(event) => {
        if (keepDesignPopoverWhileEditing(event)) return;
        skipRawCommitRef.current = true;
        onCancelPreview?.();
      }}
      onCloseAutoFocus={(event) => {
        // It has no trigger of its own to give the keyboard back to.
        event.preventDefault();
        if (document.activeElement === document.body) anchorRef.current?.querySelector<HTMLElement>("button:enabled")?.focus({ preventScroll: true });
      }}
    >
      {calm ? (
        <>
          <DesignCardRow label="Move">{number(fields[0]!)}{number(fields[1]!)}</DesignCardRow>
          <DesignCardRow label="Scale">{number(fields[2]!, "X")}{number(fields[3]!, "Y")}</DesignCardRow>
          <DesignCardRow label="Skew">{number(fields[4]!, "X")}{number(fields[5]!, "Y")}</DesignCardRow>
          <DesignCardRow label="Turn">{number(fields[6]!, "")}</DesignCardRow>
          {renderField?.("Turns around", "transform-origin", read("transform-origin", "50% 50%"), { compact: true, row: true })}
          {renderField?.("Depth", "perspective", read("perspective", "none"), { compact: true, row: true })}
          {renderField?.("Seen from", "perspective-origin", read("perspective-origin", "50% 50%"), { compact: true, row: true })}
          <DesignCardRow label="As written"><div className="zd-field">{rawInput}</div></DesignCardRow>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-2">{fields.map((field) => number(field))}</div>
          <div className="zd-field">
            <span className="zd-field-label pr-1.5 pl-2">CSS</span>
            {rawInput}
          </div>
          {renderField ? (
            <div className="grid grid-cols-2 gap-2">
              {renderField("Origin", "transform-origin", read("transform-origin", "50% 50%"))}
              {renderField("Perspective", "perspective", read("perspective", "none"))}
            </div>
          ) : null}
          {renderField?.("Perspective origin", "perspective-origin", read("perspective-origin", "50% 50%"))}
        </>
      )}
    </DesignPropertyPopover>
  );
}
