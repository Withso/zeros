// PURPOSE: A component's Options section: one row per declared option, which
// is its control. Agents create options; a person only adjusts them here.
// On the main component frame the Variant row picks which variant it shows
// (personal view state) and a row writes that variant's line, or the default
// with Default shown. Add variant adds one line: a state the main lacks
// (Hover, Pressed, Focus, Disabled, each a CSS state), or the shown values
// saved as a variant. A state lists after the others; an instance cannot pick
// one, since it shows while the instance is in that state. On an
// instance in another frame each row writes the host's attribute, a dot marks
// a value that differs from what it inherits, and Reset removes them all. A
// plain component's instance whose default slot holds only text also offers
// that text, which is the host's own. A slot row says what the slot holds;
// on an instance that filled it, Reset to default deletes those layers. An
// instance whose parts carry style overrides offers to reset them.
// Mounted only for one selected component frame or instance; a folded group
// mounts no rows. Local only.

import { designLayerBoundStyles } from "./state/design-component-bindings";
import { useContext, useEffect, useMemo, useState } from "react";
import { MoreHorizontal, Plus, RotateCcw, Sparkles } from "./design-icons";
import { COMPONENT_STATE_PRESETS, componentInheritedValues } from "@zeros/design-core/component-options";
import type { DesignFrameComponent, DesignFrameInstances } from "@zeros/protocol/design-catalog";
import type { ComponentEasing, ComponentOption, ComponentOptionValue } from "@zeros/design-core/component-options";

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  toast,
} from "../../shared/ui/primitives";
// Imported directly, not through the primitives index, so the rows load with
// this section rather than with the app.
import {
  OPTION_ROW_QUIET_TRIGGER,
  OptionActionRow,
  OptionButtonRow,
  OptionEntryRow,
  OptionGroupHeading,
  OptionNumberRow,
  OptionRangeRow,
  OptionRow,
  OptionRowLookProvider,
  OptionSegmentedRow,
  OptionSwitchRow,
  OptionTextRow,
} from "../../shared/ui/primitives/option-row";
import { cn } from "../../shared/ui/cn";
import { pillVariants } from "../../shared/ui/primitives/pill";
import type { DesignCanvasFrameWire, DesignLintReportWire } from "../../platform/git";
import { designComponentAddControlBrief, designComponentOptionsBrief, designComponentOptionsFixBrief, type DesignAgentBrief } from "./design-agent-brief";
import { DesignColorPicker } from "./design-color-picker";
import { DesignColorSwatch } from "./design-color-swatch";
import { DesignCardContext, InspectorIconButton, InspectorSection, useDesignPopoverSide } from "./design-inspector-kit";
import {
  commitDesignComponentOption,
  commitDesignComponentStateVariant,
  commitDesignComponentVariant,
  commitDesignInstanceAllOverridesReset,
  commitDesignInstanceAttributes,
  commitDesignInstanceOlderOverridesReset,
  commitDesignInstanceSlotReset,
  commitDesignInstanceText,
  designInstanceResetAllFits,
  createDesignComponentPreview,
  designComponentAttributeText,
  designComponentPreviewProperties,
  designComponentRecordProblem,
  designInstanceHasSuppliedContent,
  designComponentVariantName,
  designInstanceVisualStyleProperties,
  designInstanceIgnoredAttributes,
  designInstanceOlderOverridesIn,
  designInstanceOptionState,
  readDesignFrameComponent,
  sameDesignComponentValue,
} from "./state/design-component-options";
import { DESIGN_OPTIONS_NOT_APPLIED_MESSAGES, designComponentSlotLabel, designPartOverrideAttribute } from "./state/design-component-parts";
import { showDesignComponentVariant } from "./state/design-component-variants";

const EASINGS = [
  { value: "linear", label: "Linear" },
  { value: "ease", label: "Ease" },
  { value: "ease-in", label: "Ease in" },
  { value: "ease-out", label: "Ease out" },
  { value: "ease-in-out", label: "Ease in out" },
] as const;
/** Up to this many choices sit in the row; more become a menu. */
const SEGMENTED_CHOICES = 3;
const MAX_DURATION_MS = 1_000;
/** Taking a value back shows with the pointer on its row or by keyboard; its
 * place is always kept, so nothing moves. */
const QUIET_ACTION = "opacity-0 group-hover/option:opacity-100 focus-visible:opacity-100";

const NO_VALUES: ReadonlyMap<string, ComponentOptionValue> = new Map();
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** A variant's name as a person reads it: "wide-plan" is Wide plan. */
const variantLabel = (name: string) => {
  const words = name.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export function designComponentOptionProvenanceLabel(
  component: string,
  variant: string | null,
  inherited: ComponentOptionValue | undefined,
  overridden = false,
): string {
  const source = `${component}/${variant ? variantLabel(variant) : "Default"}`;
  const value = inherited === undefined ? "the selected variant's value" : designComponentAttributeText(inherited);
  return overridden ? `Overridden here. Reset to inherit ${source}: ${value}.` : `Inherited from ${source}: ${value}.`;
}

/** What the section edits: the main component frame itself, or one instance
 * of a component placed in this frame. */
export type DesignComponentOptionsTarget =
  /** undeclared: registered without an options template, so it has no variants to add to yet. */
  | { kind: "main"; component: DesignFrameComponent; undeclared?: true }
  | {
      kind: "instance";
      /** The host layer's data-oid. */
      nodeId: string;
      /** The component's name and title, as the header reads it. */
      title: string;
      host: DesignFrameInstances["hosts"][string];
      component: DesignFrameInstances["components"][string];
      /** What the frame shows when this instance's values did not apply. */
      notApplied?: "last-good" | "defaults" | "nothing";
    };

export function DesignComponentOptions({
  workspaceId,
  frame,
  target,
  directory,
  lint,
  disabled,
  active = true,
  shownVariant = null,
  only,
  except,
  embedded = false,
  onAskAgent,
  children,
}: {
  workspaceId: string;
  frame: DesignCanvasFrameWire;
  target: DesignComponentOptionsTarget;
  directory: string;
  lint: DesignLintReportWire | null;
  disabled: boolean;
  active?: boolean;
  shownVariant?: string | null;
  /** A layer of the component is selected: only the controls bound to it. */
  only?: { controls: readonly string[]; layer: { id: string; name: string } };
  /** Only the rows, for a control shown in another section (Size). */
  embedded?: boolean;
  /** Controls another section already shows (an instance's size controls). */
  except?: readonly string[];
  onAskAgent?: (brief: DesignAgentBrief) => void;
  /** Rows that follow the controls, before the one that asks the agent. */
  children?: React.ReactNode;
}) {
  const instance = target.kind === "instance" ? target : null;
  const view = readDesignFrameComponent(target.component);
  const { declaration } = view;
  /** In the style card the rows are quiet, without a heading of their own. */
  const quiet = useContext(DesignCardContext);
  const notApplied = instance ? (instance.host.failed ? instance.notApplied ?? "defaults" : undefined) : view.notApplied;
  // Keyed by the host's record, which a new generation replaces.
  const host = instance?.host;
  const instanceState = useMemo(
    () => (host ? designInstanceOptionState(declaration, host.attributes) : null),
    [declaration, host],
  );
  const variant = instanceState ? instanceState.variant : shownVariant;
  // What a row shows before anything is set here: the main's shown variant,
  // else its defaults; an instance's own values.
  const base = useMemo(
    () => instanceState?.values ?? componentInheritedValues(declaration, shownVariant),
    [declaration, instanceState, shownVariant],
  );
  // A value written and not yet in a new generation: the row keeps showing it.
  // It belongs to the generation and variant it was written against, so a new
  // one shows its own values without another render to clear it.
  const generation = `${frame.sourceVersion}\0${shownVariant ?? ""}`;
  const [unconfirmed, setUnconfirmed] = useState<{ generation: string; values: ReadonlyMap<string, ComponentOptionValue> }>(() => ({ generation, values: NO_VALUES }));
  const pending = unconfirmed.generation === generation ? unconfirmed.values : NO_VALUES;
  // A later generation retires such values for good: an undo restores the
  // bytes, and with them the content hash, of the generation they were
  // written against.
  useEffect(() => {
    setUnconfirmed((previous) => (previous.generation === generation || previous.values === NO_VALUES ? previous : { generation, values: NO_VALUES }));
  }, [generation]);
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const [naming, setNaming] = useState(false);
  const [confirmResetAll, setConfirmResetAll] = useState(false);
  const preview = useMemo(
    () => createDesignComponentPreview(workspaceId, frame.file, frame.sourceVersion, instance?.nodeId),
    [workspaceId, frame.file, frame.sourceVersion, instance?.nodeId],
  );
  useEffect(() => () => preview.clear(), [preview]);
  useEffect(() => { if (!active) preview.clear(); }, [active, preview]);
  useEffect(() => { if (!active) setConfirmResetAll(false); }, [active]);

  const actionDisabled = disabled || !active;

  const current = (option: ComponentOption): ComponentOptionValue => pending.get(option.name) ?? base.get(option.name) ?? option.default;
  const shownValues = () => new Map<string, ComponentOptionValue>(declaration.options.map((entry) => [entry.name, current(entry)]));
  const values = (option: ComponentOption, value: ComponentOptionValue) => shownValues().set(option.name, value);
  const show = (option: ComponentOption, value: ComponentOptionValue) => {
    if (active && view.reach[option.name] === "css") preview.set(designComponentPreviewProperties(declaration, values(option, value)));
  };
  const failed = (label: string) => (error: unknown) => {
    preview.clear();
    toast.error(`Couldn’t change ${label}`, { description: errorMessage(error) });
  };
  const commit = (option: ComponentOption, value: ComponentOptionValue) => {
    if (!active) return;
    if (sameDesignComponentValue(value, current(option))) {
      preview.clear();
      return;
    }
    setUnconfirmed((previous) => ({ generation, values: new Map(previous.generation === generation ? previous.values : NO_VALUES).set(option.name, value) }));
    // A failure after a newer generation arrived has nothing left to undo.
    const forget = () => setUnconfirmed((previous) => {
      if (previous.generation !== generation) return previous;
      const values = new Map(previous.values);
      values.delete(option.name);
      return { generation, values };
    });
    // An instance's value that lands on what it inherits needs no attribute.
    const written = instance && instanceState
      ? commitDesignInstanceAttributes(workspaceId, frame, instance.nodeId,
        { [option.name]: sameDesignComponentValue(value, instanceState.inherited.get(option.name)) ? null : designComponentAttributeText(value) },
        `Set ${option.name}`)
      : commitDesignComponentOption(workspaceId, frame, option.name, value, shownVariant);
    void written.catch((error) => {
      forget();
      failed(option.label)(error);
    });
  };
  const chooseVariant = (next: string | null) => {
    if (!active || next === variant) return;
    if (!instance) {
      showDesignComponentVariant(workspaceId, frame.file, next);
      return;
    }
    void commitDesignInstanceAttributes(workspaceId, frame, instance.nodeId, { "zd-variant": next }, next ? `Use variant ${next}` : "Use Default")
      .catch(failed("the variant"));
  };
  // On a part, Reset takes back only the controls listed for it.
  const resettable = instanceState ? [...instanceState.overridden].filter((name) => !only || only.controls.includes(name)) : [];
  const reset = instance && resettable.length
    ? () => {
        if (!active) return;
        const removed: Record<string, null> = Object.fromEntries(resettable.map((name) => [name, null]));
        void commitDesignInstanceAttributes(workspaceId, frame, instance.nodeId, removed, `Reset ${instance.title}`).catch(failed("the controls"));
      }
    : undefined;
  const overridden = instance ? Object.keys(instance.host.overrides ?? {}) : [];
  // The instance's own style is what it overrides on its root, its box.
  const ownStyle = instance?.host.style;
  const visualStyleCount = designInstanceVisualStyleProperties(ownStyle).length;
  const slottedLayers = [...new Set(Object.values(instance?.host.slotted ?? {}).flat())];
  const resetText = Boolean(instance?.host.text?.length);
  const hasSuppliedContent = designInstanceHasSuppliedContent(slottedLayers, instance?.host.text);
  const canResetAll = Boolean(instance && ((instanceState?.overridden.size ?? 0) > 0 || overridden.length > 0 || visualStyleCount > 0 || slottedLayers.length > 0 || resetText)) &&
    designInstanceResetAllFits({ options: instanceState?.overridden.size ?? 0, parts: overridden.length, style: visualStyleCount > 0, slotted: slottedLayers.length, text: resetText });
  // Older overrides: styles an earlier app wrote on this instance or its
  // parts. They still render; the app no longer writes them, so it only
  // offers to remove them, in one step.
  // A raw size over what a control sets counts too: it sits over that
  // control. On a part, the line is that part's override alone.
  const older = instance
    ? designInstanceOlderOverridesIn(instance.host, designLayerBoundStyles(workspaceId, frame as never, instance.nodeId, { confirmed: true }), only?.layer.id)
    : { parts: [], style: [] };
  const olderCount = older.parts.length + older.style.length;
  const canResetOlder = olderCount > 0 &&
    designInstanceResetAllFits({ options: 0, parts: older.parts.length, style: older.style.length > 0, slotted: 0, text: false });
  const resetOlder = () => {
    if (!instance || !canResetOlder || !active) return;
    if (only) {
      void commitDesignInstanceAttributes(workspaceId, frame, instance.nodeId,
        Object.fromEntries(older.parts.map((part) => [designPartOverrideAttribute(part), null])), "Reset older override")
        .catch(failed("the older override"));
      return;
    }
    void commitDesignInstanceOlderOverridesReset(workspaceId, frame, instance.nodeId)
      .catch(failed("the older overrides"));
  };
  const resetAll = () => {
    if (!instance || !canResetAll || !active) return;
    setConfirmResetAll(false);
    void commitDesignInstanceAllOverridesReset(workspaceId, frame, instance.nodeId)
      .catch(failed("all component overrides"));
  };
  const requestResetAll = () => {
    if (!canResetAll || !active) return;
    if (hasSuppliedContent) setConfirmResetAll(true);
    else resetAll();
  };
  const resetSlot = (label: string, layers: readonly string[]) => {
    if (!active) return;
    void commitDesignInstanceSlotReset(workspaceId, frame, layers, label).catch(failed(label));
  };
  // The default slot is no declared option; it has a row once it holds layers.
  const defaultSlotted = instance?.host.slotted?.[""];
  const addState = (preset: (typeof COMPONENT_STATE_PRESETS)[number]) => {
    if (!active) return;
    void commitDesignComponentStateVariant(workspaceId, frame, preset)
      .then(() => showDesignComponentVariant(workspaceId, frame.file, preset.name))
      .catch((error) => toast.error(`Couldn’t add the ${preset.label} state`, { description: errorMessage(error) }));
  };
  const saveVariant = (typed: string) => {
    if (!active) return null;
    const named = designComponentVariantName(declaration, typed);
    if ("error" in named) return named.error;
    setNaming(false);
    void commitDesignComponentVariant(workspaceId, frame, declaration, named.name, shownValues())
      .then(() => showDesignComponentVariant(workspaceId, frame.file, named.name))
      .catch((error) => toast.error("Couldn’t save the variant", { description: errorMessage(error) }));
    return null;
  };

  const title = instance ? instance.title : frame.title;
  const askToChange = onAskAgent && !instance ? () => onAskAgent(designComponentOptionsBrief({ directory, frame: frame.file, title })) : undefined;
  // An instance's controls are its main's to add; the brief names the main, and the layer when one is selected.
  const askToAdd = onAskAgent && instance
    ? () => onAskAgent(designComponentAddControlBrief({ directory, file: instance.component.file, title: instance.title, ...(only ? { layer: only.layer } : {}) }))
    : undefined;
  const askToFix =
    onAskAgent && notApplied
      ? () =>
          onAskAgent(designComponentOptionsFixBrief({
            directory,
            frame: frame.file,
            title: instance ? `the ${instance.title} instance in ${frame.title}` : title,
            shows: notApplied,
            problems: (lint?.violations ?? [])
              .filter((violation) => violation.file === frame.file && violation.ruleId.startsWith("component-"))
              .slice(0, 20)
              .map((violation) => ({ line: violation.line, message: violation.message })),
          }))
      : undefined;

  const rows: React.ReactNode[] = [];
  let group: string | undefined;
  const shownOptions = declaration.options.filter((option) =>
    (!only || only.controls.includes(option.name)) && !except?.includes(option.name));
  for (const option of shownOptions) {
    if (option.group !== group) {
      group = option.group;
      if (group) {
        const name = group;
        rows.push(
          <OptionGroupHeading
            key={`group:${name}:${option.name}`}
            label={name}
            expanded={!folded.has(name)}
            onToggle={() => setFolded((previous) => {
              const next = new Set(previous);
              if (!next.delete(name)) next.add(name);
              return next;
            })}
          />,
        );
      }
    }
    if (option.group && folded.has(option.group)) continue;
    if (option.kind === "slot") {
      rows.push(<OptionSlotRow key={option.name} label={option.label} layers={instance ? instance.host.slotted?.[option.name] ?? [] : null}
        disabled={actionDisabled} onReset={(layers) => resetSlot(option.label, layers)} />);
      continue;
    }
    const value = current(option);
    const inherited = instanceState?.inherited.get(option.name);
    const optionOverridden = Boolean(instance && instanceState?.overridden.has(option.name));
    const resetOption = instance && optionOverridden ? (
      <Tooltip label={designComponentOptionProvenanceLabel(instance.title, variant, inherited, true)}>
        <InspectorIconButton
          label={`Reset ${option.label} to its inherited value`}
          data-design-component-option-reset={option.name}
          disabled={actionDisabled}
          className={quiet ? QUIET_ACTION : undefined}
          onClick={() => { if (active) void commitDesignInstanceAttributes(workspaceId, frame, instance.nodeId,
            { [option.name]: null }, `Reset ${option.label}`).catch(failed(option.label))}
          }
        >
          <RotateCcw />
        </InspectorIconButton>
      </Tooltip>
    ) : undefined;
    const control = (
      <DesignComponentOptionRow
        option={option}
        action={quiet ? resetOption : undefined}
        value={value}
        inherited={inherited}
        overridden={optionOverridden}
        disabled={actionDisabled}
        onPreview={(next) => show(option, next)}
        onCancel={() => preview.clear()}
        onCommit={(next) => commit(option, next)}
      />
    );
    if (quiet) rows.push(<div key={option.name} className="contents">{control}</div>);
    else if (resetOption) {
      rows.push(
        <div key={option.name} className="flex min-w-0 items-center gap-1">
          <div className="min-w-0 flex-1">{control}</div>
          {resetOption}
        </div>,
      );
    } else if (instance && inherited !== undefined) {
      rows.push(
        <Tooltip key={option.name} label={designComponentOptionProvenanceLabel(instance.title, variant, inherited)}>
          <div data-design-option-inherited={option.name}>{control}</div>
        </Tooltip>,
      );
    } else {
      rows.push(<div key={option.name}>{control}</div>);
    }
  }
  // A state shows while an instance is hovered, pressed, focused or disabled,
  // so an instance picks only among the others.
  const variants = declaration.variants.filter((entry) => !entry.state).map((entry) => entry.name);
  const states = instance ? [] : declaration.variants.filter((entry) => entry.state).map((entry) => entry.name);
  const creatable = !instance && !(target.kind === "main" && target.undeclared);
  const addable = COMPONENT_STATE_PRESETS.filter((preset) => !declaration.variants.some((entry) => entry.state === preset.state || entry.name === preset.name));
  const ignored = useMemo(() => (host ? designInstanceIgnoredAttributes(host) : []), [host]);
  const tooLarge = designComponentRecordProblem(target.component, title);

  if (embedded) return (
    <OptionRowLookProvider value={quiet ? "quiet" : "boxed"}>
      <div data-design-embedded-controls="" className={quiet ? "contents" : "flex flex-col gap-1.5"}>{rows}</div>
    </OptionRowLookProvider>
  );
  let textRow: React.ReactNode = null;
  if (instance && !only && instance.host.text !== undefined) {
    const { text } = instance.host;
    const resetText = quiet && text === "" ? undefined : (
      <Tooltip label="Supplied text fills the main component's default slot. Reset to show the main content.">
        <InspectorIconButton
          label="Reset text to the main component's default"
          data-design-text-reset=""
          disabled={actionDisabled || text === ""}
          className={quiet ? QUIET_ACTION : undefined}
          onClick={() => { if (active) void commitDesignInstanceText(workspaceId, frame, instance.nodeId, "", instance.host).catch(failed("the text")); }}
        >
          <RotateCcw />
        </InspectorIconButton>
      </Tooltip>
    );
    const field = (
      <OptionTextRow
        label="Text"
        value={text}
        disabled={actionDisabled}
        action={quiet ? resetText : undefined}
        onCommit={(next) => {
          if (active && next !== text) void commitDesignInstanceText(workspaceId, frame, instance.nodeId, next, instance.host).catch(failed("the text"));
        }}
      />
    );
    textRow = quiet ? field : (
      <div className="flex min-w-0 items-center gap-1">
        <div className="min-w-0 flex-1">{field}</div>
        {resetText}
      </div>
    );
  }
  const resetAllItem = (
    <DropdownMenuItem disabled={!canResetAll} onSelect={requestResetAll} data-design-reset-all-overrides="">
      <RotateCcw aria-hidden="true" />
      Reset all overrides
    </DropdownMenuItem>
  );
  // Controls are the main's to change; an instance asks for one on its main.
  const askRow = instance ? (
    <OptionActionRow disabled={actionDisabled || !askToAdd} onClick={askToAdd} data-design-options-ask-add="">
      <Sparkles aria-hidden="true" />
      Ask agent to add a control
    </OptionActionRow>
  ) : only ? null : (
    <OptionActionRow disabled={actionDisabled || !askToChange} onClick={askToChange} data-design-options-ask="">
      <Sparkles aria-hidden="true" />
      Ask agent to change controls
    </OptionActionRow>
  );
  const body = (
    <>
      {instance && olderCount > 0 ? (
        <div data-design-older-overrides={olderCount} className="text-fg2 flex min-h-7 min-w-0 items-center gap-2 px-2 text-xs">
          <Tooltip label="Styles set on this instance or its layers outside its controls. They still apply; Reset removes them.">
            <span tabIndex={0} className="min-w-0 flex-1 truncate">{olderCount} older {olderCount === 1 ? "override" : "overrides"}</span>
          </Tooltip>
          <Button type="button" variant="secondary" size="compact" data-design-older-overrides-reset="" disabled={actionDisabled || !canResetOlder} onClick={resetOlder}>
            Reset
          </Button>
        </div>
      ) : null}
      {notApplied ? (
        <OptionsNotice tone="error" role="alert" data-design-options-not-applied={notApplied}>
          <p>These controls could not be applied. {DESIGN_OPTIONS_NOT_APPLIED_MESSAGES[notApplied]}</p>
          <Button type="button" variant="secondary" size="compact" disabled={actionDisabled || !askToFix} onClick={askToFix}>
            <Sparkles aria-hidden="true" />
            Ask agent to fix
          </Button>
        </OptionsNotice>
      ) : null}
      {tooLarge ? (
        <OptionsNotice tone="error" data-design-options-too-large={target.component.exceeds}>
          <p>{tooLarge}</p>
        </OptionsNotice>
      ) : null}
      {ignored.map((message) => (
        <OptionsNotice key={message} tone="warning" data-design-options-ignored="">
          <p>{message}</p>
        </OptionsNotice>
      ))}
      {/* Without its declaration the section cannot list the variants the file declares. */}
      {!tooLarge && !only && (!instance || variants.length) ? (
        <OptionVariantRow
          variant={variant}
          variants={variants}
          states={states}
          addable={creatable ? addable : []}
          disabled={actionDisabled}
          onChoose={chooseVariant}
          onAddState={addState}
          onSave={creatable ? () => setNaming(true) : undefined}
        />
      ) : null}
      {instance && !only && !tooLarge && declaration.options.length === 0 && variants.length === 0 ? (
        <p className="text-fg3 px-2 py-1 text-3xxs" data-design-options-empty="" role="status">
          This component has no declared controls or variants.
        </p>
      ) : null}
      {naming && !tooLarge ? <OptionEntryRow label="Name" inputLabel="Variant name" placeholder="Compact" onSubmit={saveVariant} onCancel={() => setNaming(false)} /> : null}
      {rows}
      {defaultSlotted && !only ? (
        <OptionSlotRow label={designComponentSlotLabel("")} layers={defaultSlotted} disabled={actionDisabled}
          onReset={(layers) => resetSlot(designComponentSlotLabel(""), layers)} />
      ) : null}
      {textRow}
    </>
  );
  return (
    <OptionRowLookProvider value={quiet ? "quiet" : "boxed"}>
      {quiet ? (
        <div data-design-component-options={instance ? "instance" : "main"} className="contents">
          {body}
          {children}
          {askRow ? (
            <div className="flex min-w-0 items-center gap-0.5 pt-1.5">
              {askRow}
              {instance ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <InspectorIconButton label="More component actions" data-design-component-actions="" disabled={actionDisabled}>
                      <MoreHorizontal />
                    </InspectorIconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem disabled={!reset} onSelect={reset} data-design-options-reset="">
                      <RotateCcw aria-hidden="true" />
                      Reset controls
                    </DropdownMenuItem>
                    {only ? null : resetAllItem}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
      <InspectorSection
      title="Controls"
      data-design-component-options={instance ? "instance" : "main"}
      bodyClassName="gap-1.5"
      actions={instance ? (
        <>
          <InspectorIconButton label="Reset controls" data-design-options-reset="" disabled={actionDisabled || !reset} onClick={reset}>
            <RotateCcw />
          </InspectorIconButton>
          {/* Reset all is the instance's, not offered from one of its parts. */}
          {only ? null : (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <InspectorIconButton label="More component actions" data-design-component-actions="" disabled={actionDisabled}>
                  <MoreHorizontal />
                </InspectorIconButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">{resetAllItem}</DropdownMenuContent>
            </DropdownMenu>
          )}
        </>
      ) : undefined}
    >
        {body}
        {children}
        {askRow}
      </InspectorSection>
      )}
      <Dialog open={confirmResetAll} onOpenChange={setConfirmResetAll}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>Reset all overrides?</DialogTitle>
            <DialogDescription>
              Removes this instance’s slot layers, text, controls and styles. The main component and other instances stay as they are.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={() => setConfirmResetAll(false)}>Cancel</Button>
            <Button type="button" variant="destructive" onClick={resetAll}>Reset overrides</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </OptionRowLookProvider>
  );
}

/** A message in this section, shown whole: what it says is the reason. */
function OptionsNotice({ tone, className, children, ...props }: React.HTMLAttributes<HTMLDivElement> & { tone: "error" | "warning" }) {
  return (
    <div
      {...props}
      className={cn("flex flex-col items-start gap-2 rounded-md p-2.5 text-3xxs leading-4.5",
        tone === "error" ? "bg-red-bg text-red-on-bg" : "bg-yellow-bg text-yellow-on-bg", className)}
    >
      {children}
    </div>
  );
}

/** Which variant shows (the main) or applies (an instance): Default, then
 * the declared variants, then on the main its states. The main's Add
 * variant menu offers the states it lacks and saving the shown values. */
function OptionVariantRow({ variant, variants, states, addable, disabled, onChoose, onAddState, onSave }: {
  variant: string | null; variants: readonly string[]; states: readonly string[];
  addable: readonly (typeof COMPONENT_STATE_PRESETS)[number][]; disabled: boolean;
  onChoose: (variant: string | null) => void; onAddState: (preset: (typeof COMPONENT_STATE_PRESETS)[number]) => void; onSave?: () => void;
}) {
  const quiet = useContext(DesignCardContext);
  const add = onSave ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <InspectorIconButton label="Add variant" size="row" className={quiet ? undefined : "bg-bg2 size-8 rounded-md"} disabled={disabled} data-design-options-add-variant="">
          <Plus />
        </InspectorIconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {addable.map((preset) => (
          <DropdownMenuItem key={preset.name} onSelect={() => onAddState(preset)} data-design-options-add-state={preset.name}>
            {preset.label}
          </DropdownMenuItem>
        ))}
        {addable.length ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem onSelect={onSave}>Save current as variant…</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
  const menu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <OptionButtonRow label="Variant" aria-label="Variant" action={quiet ? add : undefined} disabled={disabled} data-design-options-variant="">
          {variant ? variantLabel(variant) : "Default"}
        </OptionButtonRow>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuRadioGroup value={variant ?? ""} onValueChange={(next) => onChoose(next || null)}>
          {/* The attribute the Use Default button carried, kept for its selectors. */}
          <DropdownMenuRadioItem value="" data-design-options-use-default="">Default</DropdownMenuRadioItem>
          {variants.map((name) => (
            <DropdownMenuRadioItem key={name} value={name}>{variantLabel(name)}</DropdownMenuRadioItem>
          ))}
          {states.length ? <DropdownMenuSeparator /> : null}
          {states.map((name) => (
            <DropdownMenuRadioItem key={name} value={name} data-design-options-state={name}>{variantLabel(name)}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
  if (quiet || !add) return menu;
  return (
    <div className="flex items-center gap-1.5">
      <div className="min-w-0 flex-1">{menu}</div>
      {add}
    </div>
  );
}

interface RowProps<T extends ComponentOptionValue> {
  option: ComponentOption;
  value: T;
  /** An instance's inherited value; absent on the main. */
  inherited?: T;
  overridden?: boolean;
  disabled: boolean;
  /** In a quiet row: what takes the value back. */
  action?: React.ReactNode;
  onPreview: (value: ComponentOptionValue) => void;
  onCancel: () => void;
  onCommit: (value: ComponentOptionValue) => void;
}

function DesignComponentOptionRow({ option, value, inherited, overridden, disabled, action, onPreview, onCancel, onCommit }: RowProps<ComponentOptionValue>) {
  const quiet = useContext(DesignCardContext);
  const changed = overridden ?? (inherited !== undefined && !sameDesignComponentValue(value, inherited));
  switch (option.kind) {
    case "number":
      return option.min !== undefined && option.max !== undefined ? (
        <OptionRangeRow
          label={option.label}
          value={value as number}
          min={option.min}
          max={option.max}
          step={option.step}
          unit={option.unit}
          disabled={disabled}
          changed={changed}
          action={action}
          onPreview={onPreview}
          onCancel={onCancel}
          onCommit={onCommit}
        />
      ) : (
        <OptionNumberRow label={option.label} value={value as number} step={option.step} unit={option.unit} disabled={disabled} changed={changed} action={action} onCommit={onCommit} />
      );
    case "boolean":
      return <OptionSwitchRow label={option.label} value={value as boolean} disabled={disabled} changed={changed} action={action} onCommit={onCommit} />;
    case "choice": {
      const choices = option.choices.map((choice, index) => ({ value: choice, label: option.choiceLabels[index] ?? choice }));
      // A quiet row says its choice as a word, like every other row.
      return choices.length <= SEGMENTED_CHOICES && !quiet ? (
        <OptionSegmentedRow label={option.label} value={value as string} choices={choices} disabled={disabled} changed={changed} onCommit={onCommit} />
      ) : (
        <OptionMenuRow label={option.label} value={value as string} choices={choices} disabled={disabled} changed={changed} action={action} onCommit={onCommit} />
      );
    }
    case "text":
      return <OptionTextRow label={option.label} value={value as string} disabled={disabled} changed={changed} action={action} onCommit={onCommit} />;
    case "color":
      return <OptionColorRow label={option.label} value={value as string} disabled={disabled} changed={changed} action={action} onPreview={onPreview} onCancel={onCancel} onCommit={onCommit} />;
    case "easing":
      return <OptionEasingRows label={option.label} value={value as ComponentEasing} inherited={inherited as ComponentEasing | undefined} overridden={overridden} disabled={disabled}
        action={action} onPreview={onPreview} onCancel={onCancel} onCommit={onCommit} />;
    case "slot":
      return null;
  }
}

/** A slot: on the main, that it is one; on an instance, the layers it put
 * there (or that it shows the main's), with Reset to default. */
function OptionSlotRow({ label, layers, disabled, onReset }: {
  label: string; layers: readonly string[] | null; disabled: boolean; onReset: (layers: readonly string[]) => void;
}) {
  const filled = !!layers?.length;
  const quiet = useContext(DesignCardContext);
  const reset = filled ? (
    <InspectorIconButton label={`Reset ${label} to default`} data-design-slot-reset="" disabled={disabled} className={quiet ? QUIET_ACTION : undefined}
      onClick={() => onReset(layers!)}>
      <RotateCcw />
    </InspectorIconButton>
  ) : null;
  return (
    <OptionRow label={label} changed={filled} action={quiet ? reset : undefined} data-design-option-slot={layers === null ? "main" : layers.length}>
      <span className={cn("text-fg2", quiet && "pr-2")}>
        {layers === null ? "Slot" : filled ? (layers.length === 1 ? "1 layer" : `${layers.length} layers`) : "Default"}
      </span>
      {quiet ? null : reset}
    </OptionRow>
  );
}

function OptionMenuRow({ label, value, choices, disabled, changed, action, onCommit }: {
  label: string; value: string; choices: { value: string; label: string }[]; disabled: boolean; changed: boolean; action?: React.ReactNode; onCommit: (value: string) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <OptionButtonRow label={label} aria-label={label} disabled={disabled} changed={changed} action={action}>
          {choices.find((choice) => choice.value === value)?.label ?? value}
        </OptionButtonRow>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-48">
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => { if (next !== value) onCommit(next); }}>
          {choices.map((choice) => (
            <DropdownMenuRadioItem key={choice.value} value={choice.value}>{choice.label}</DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const TOKEN = /^var\(\s*--([A-Za-z0-9_-]+)\s*\)$/;

function OptionColorRow({ label, value, disabled, changed, action, onPreview, onCancel, onCommit }: {
  label: string; value: string; disabled: boolean; changed: boolean; action?: React.ReactNode;
  onPreview: (value: string) => void; onCancel: () => void; onCommit: (value: string) => void;
}) {
  const token = TOKEN.exec(value)?.[1];
  const quiet = useContext(DesignCardContext);
  const side = useDesignPopoverSide();
  return (
    <OptionRow label={label} changed={changed} action={action}>
      <DesignColorPicker
        value={value}
        label={label}
        disabled={disabled}
        tokenName={token}
        side={side}
        className={quiet ? cn(OPTION_ROW_QUIET_TRIGGER, "w-auto") : "size-auto h-6 gap-1.5 rounded-sm px-0"}
        trigger={quiet ? (
          <>
            <DesignColorSwatch value={value} className="size-3.5" />
            <span className="truncate">{token ?? (/^#/.test(value) ? value.slice(1).toUpperCase() : value)}</span>
          </>
        ) : (
          <>
            {token ? <span className={pillVariants({ tone: "token" })}>{token}</span> : <span className="text-fg1 tabular-nums">{value}</span>}
            <DesignColorSwatch value={value} className="size-4.5" />
          </>
        )}
        onPreview={onPreview}
        onCancelPreview={onCancel}
        onCommit={onCommit}
      />
    </OptionRow>
  );
}

const SPRING = /^spring\(([^)]*)\)$/;
const KEYWORD_CURVES: Record<string, [number, number, number, number]> = {
  linear: [0, 0, 1, 1],
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

/** The curve as a path in a 240 × 96 box with a 6px inset. */
function curvePath(curve: string): string {
  const x = (t: number) => 6 + t * 228;
  const y = (v: number) => 86 - v * 74;
  const spring = SPRING.exec(curve);
  if (spring) {
    const bounce = Math.min(Math.max(Number(spring[1]), 0), 1);
    const damping = 1 - bounce * 0.9;
    const omega = 2 * Math.PI * 1.6;
    const points: string[] = [];
    for (let index = 0; index <= 48; index += 1) {
      const t = index / 48;
      let v: number;
      if (damping >= 1) v = 1 - Math.exp(-omega * t) * (1 + omega * t);
      else {
        const damped = omega * Math.sqrt(1 - damping * damping);
        v = 1 - Math.exp(-damping * omega * t) * (Math.cos(damped * t) + ((damping * omega) / damped) * Math.sin(damped * t));
      }
      points.push(`${x(t).toFixed(1)} ${y(index === 48 ? 1 : v).toFixed(1)}`);
    }
    return `M${points.join("L")}`;
  }
  const cubic = /^cubic-bezier\(([^)]*)\)$/.exec(curve)?.[1]?.split(",").map(Number);
  const [x1, y1, x2, y2] = cubic && cubic.length === 4 ? cubic : KEYWORD_CURVES[curve] ?? KEYWORD_CURVES.ease!;
  return `M${x(0)} ${y(0)}C${x(x1!)} ${y(y1!)} ${x(x2!)} ${y(y2!)} ${x(1)} ${y(1)}`;
}

/** The curve alone, small. */
const EasingCurve = ({ curve, className }: { curve: string; className?: string }) => (
  <svg viewBox="0 0 240 96" preserveAspectRatio="none" fill="none" stroke="currentColor" aria-hidden="true" className={className}>
    <path d={curvePath(curve)} strokeWidth="1.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
  </svg>
);

function OptionEasingRows({ label, value, inherited, overridden, disabled, action, onPreview, onCancel, onCommit }: {
  label: string; value: ComponentEasing; inherited?: ComponentEasing; overridden?: boolean; disabled: boolean; action?: React.ReactNode;
  onPreview: (value: ComponentEasing) => void; onCancel: () => void; onCommit: (value: ComponentEasing) => void;
}) {
  const curveChanged = overridden ?? (inherited !== undefined && inherited.curve !== value.curve);
  const durationChanged = overridden ?? (inherited !== undefined && inherited.duration !== value.duration);
  const spring = SPRING.exec(value.curve);
  const bounce = spring ? Number(spring[1]) : 0;
  const keyword = EASINGS.find((easing) => easing.value === value.curve);
  const bounceRow = (
    <OptionRangeRow
      label="Bounce"
      value={bounce}
      min={0}
      max={1}
      step={0.05}
      disabled={disabled}
      changed={curveChanged}
      onPreview={(next) => onPreview({ ...value, curve: `spring(${next})` })}
      onCancel={onCancel}
      onCommit={(next) => onCommit({ ...value, curve: `spring(${next})` })}
    />
  );
  const durationRow = (
    <OptionRangeRow
      label="Duration"
      value={value.duration}
      min={0}
      max={Math.max(MAX_DURATION_MS, value.duration)}
      unit="ms"
      disabled={disabled}
      changed={durationChanged}
      onPreview={(next) => onPreview({ ...value, duration: next })}
      onCancel={onCancel}
      onCommit={(next) => onCommit({ ...value, duration: next })}
    />
  );
  if (useContext(DesignCardContext)) {
    // The curve is one choice, a spring among them, drawn small beside its name.
    return (
      <div role="group" aria-label={label} className="contents" data-design-option-easing={spring ? "spring" : "curve"}>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <OptionButtonRow label={label} aria-label={`${label} curve`} disabled={disabled} changed={curveChanged || durationChanged} action={action}>
              <span className="flex items-center gap-1.5">
                <EasingCurve curve={value.curve} className="text-fg3 h-3 w-5 shrink-0" />
                {spring ? "Spring" : keyword?.label ?? "Custom"}
              </span>
            </OptionButtonRow>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuRadioGroup value={spring ? "spring" : keyword?.value ?? ""}
              onValueChange={(next) => { if (next !== value.curve && !(spring && next === "spring")) onCommit({ ...value, curve: next === "spring" ? "spring(0.2)" : next }); }}>
              {EASINGS.map((easing) => (
                <DropdownMenuRadioItem key={easing.value} value={easing.value}>{easing.label}</DropdownMenuRadioItem>
              ))}
              <DropdownMenuRadioItem value="spring">Spring</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {spring ? bounceRow : null}
        {durationRow}
      </div>
    );
  }
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-1.5" data-design-option-easing={spring ? "spring" : "curve"}>
      {/* A component may declare several easings; the name says which curve this is. */}
      <span className="text-fg2 mt-1.5 px-0.5 text-3xxs leading-4">{label}</span>
      <div role="img" aria-label={`${label} curve`} className="bg-bg2 text-fg2 relative h-24 overflow-hidden rounded-md">
        <svg viewBox="0 0 240 96" preserveAspectRatio="none" fill="none" stroke="currentColor" aria-hidden="true" className="block size-full">
          <path d="M0 48h240M80 0v96M160 0v96" strokeWidth="1" opacity="0.25" />
          <path d={curvePath(value.curve)} strokeWidth="2" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </svg>
      </div>
      <OptionSegmentedRow
        label="Type"
        value={spring ? "spring" : "easing"}
        choices={[{ value: "easing", label: "Easing" }, { value: "spring", label: "Spring" }]}
        disabled={disabled}
        changed={curveChanged}
        onCommit={(type) => onCommit({ ...value, curve: type === "spring" ? "spring(0.2)" : "ease-out" })}
      />
      {spring ? bounceRow : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <OptionButtonRow label="Curve" aria-label={`${label} curve`} disabled={disabled} changed={curveChanged}>
              {keyword?.label ?? "Custom"}
            </OptionButtonRow>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuRadioGroup value={keyword?.value ?? ""} onValueChange={(next) => { if (next !== value.curve) onCommit({ ...value, curve: next }); }}>
              {EASINGS.map((easing) => (
                <DropdownMenuRadioItem key={easing.value} value={easing.value}>{easing.label}</DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {durationRow}
    </div>
  );
}
