// PURPOSE: The briefs Design sends to an agent for "Ask agent to sync",
// "Ask agent to fix", "Ask agent to change", Tidy and a component's options. They stay short: the
// procedure lives in the packaged Zeros Design skill, so typing "sync my
// styles" in any chat matches them.

import type { DesignLintViolationWire, DesignStyleSourceWire } from "../../platform/git";

export interface DesignAgentBrief {
  /** What the person sees in the chat, marked as sent by Zeros. */
  label: string;
  /** What the agent receives. */
  text: string;
}

const SKILL_PROCEDURE = 'Follow "Sync the application\'s styles" in the Zeros Design skill';
/** The engine's App fonts source, built from the canvas `fonts` list. */
const FONTS_SOURCE_ID = "@fonts";
const CODE_RULE = "Ask before changing application code.";

const VALUE_CODE_POINTS = 200;
const LIST_ITEMS = 50;
const SOURCE_MESSAGES = 10;
const LINE_BREAKING = /[\p{Cc}\u2028\u2029]+/gu;

/** Frame text on one line and bounded: layer names, values and messages come
 * from files anyone can edit, and the brief reaches the agent as the person's
 * own message. */
function inline(value: string): string {
  const points = Array.from(value.replace(LINE_BREAKING, " ").trim());
  return points.length > VALUE_CODE_POINTS ? `${points.slice(0, VALUE_CODE_POINTS - 1).join("")}…` : points.join("");
}

/** Frame text as a double-quoted value that cannot close its quote or start
 * a new line. */
function quoted(value: string): string {
  return JSON.stringify(inline(value));
}

function bounded<T>(items: readonly T[], limit: number, line: (item: T) => string, prefix = ""): string[] {
  const shown = items.slice(0, limit).map(line);
  return items.length > limit ? [...shown, `${prefix}and ${items.length - limit} more`] : shown;
}

function sourceLine(source: DesignStyleSourceWire): string {
  const problems = bounded(
    source.messages.filter((message) => message.level !== "info"),
    SOURCE_MESSAGES,
    (message) => quoted(message.text),
  );
  return `- ${quoted(source.id)} (${quoted(source.kind)}, ${quoted(source.path)}): ${source.status}${problems.length ? ` — ${problems.join(" ")}` : ""}`;
}

const listLines = <T>(items: readonly T[], line: (item: T) => string): string[] => bounded(items, LIST_ITEMS, line, "- ");

/** Set up syncing, or change it, for a whole Design directory. */
export function designSyncBrief(
  directory: string,
  sources: readonly DesignStyleSourceWire[],
): DesignAgentBrief {
  return {
    label: sources.length ? "Update style syncing" : "Set up style syncing",
    text: [
      `Set up style syncing for the Design directory ${quoted(directory)}.`,
      `${SKILL_PROCEDURE}: find this repository's stylesheets, tokens, themes and fonts, declare them in ${quoted(`${directory}/meta/canvas.json`)}, check them with \`zeros-engine design styles\`, and tell me what you set up and anything I need to decide.`,
      CODE_RULE,
      sources.length
        ? `Current style sources:\n${listLines(sources, sourceLine).join("\n")}`
        : "The directory declares no style sources yet.",
    ].join("\n"),
  };
}

/** Fix one source whose declaration no longer matches the repository. */
export function designSourceFixBrief(
  directory: string,
  source: DesignStyleSourceWire,
): DesignAgentBrief {
  return {
    label: `Fix style source ${inline(source.title)}`,
    text: [
      source.id === FONTS_SOURCE_ID
        ? `The App fonts (the \`fonts\` list) in the Design directory ${quoted(directory)} need fixing:`
        : `The style source ${quoted(source.id)} in the Design directory ${quoted(directory)} needs fixing:`,
      sourceLine(source),
      `${SKILL_PROCEDURE} to correct its declaration in ${quoted(`${directory}/meta/canvas.json`)}, check it with \`zeros-engine design styles\`, and tell me what changed.`,
      CODE_RULE,
    ].join("\n"),
  };
}

/** Free a value a rule forces with !important, so the Style panel can edit
 * it on this layer. */
export function designForcedValueBrief(input: {
  directory: string;
  frame: string;
  layer: string;
  nodeId: string;
  property: string;
  /** The field's name in the panel, for the chat label. */
  label: string;
  /** The value as the person sees it written. */
  value: string;
  rule: string;
  /** Where the rule is written, as the panel names it. */
  source?: string;
}): DesignAgentBrief {
  const where = input.source ? `${quoted(input.rule)} in ${quoted(input.source)}` : quoted(input.rule);
  return {
    label: `Change ${inline(input.label)} on ${inline(input.layer)}`,
    text: [
      `In the frame ${quoted(input.frame)} in the Design directory ${quoted(input.directory)}, the layer ${quoted(input.layer)} (data-oid ${quoted(input.nodeId)}) shows ${quoted(input.property)}: ${quoted(input.value)}, forced by ${where} with !important, so the properties panel cannot edit it.`,
      "Remove the !important, or move the value so this layer's own value can be edited, without changing how other layers look. Tell me what you changed.",
      CODE_RULE,
    ].join("\n"),
  };
}

/** Tidy a frame's changes made by hand: the procedure is in the skill. */
export function designTidyBrief(input: {
  directory: string;
  frame: string;
  changes: readonly {
    oid: string;
    layer: string;
    property: string;
    value: string;
    replaced: { value: string; selector?: string; component?: string };
  }[];
}): DesignAgentBrief {
  const count = input.changes.length;
  const from = (replaced: (typeof input.changes)[number]["replaced"]) =>
    replaced.component
      ? `the component ${quoted(replaced.component)}`
      : replaced.selector !== undefined ? quoted(replaced.selector) : "a rule";
  return {
    label: `Tidy ${count} ${count === 1 ? "change" : "changes"} in ${inline(input.frame)}`,
    text: [
      `Tidy the changes made by hand in the frame ${quoted(input.frame)}${input.directory ? ` in the Design directory ${quoted(input.directory)}` : ""}.`,
      'Follow "Tidy changes made by hand" in the Zeros Design skill. The frame must look the same. Do not stage or commit. Tell me what moved where.',
      CODE_RULE,
      `Changes (value on the layer over the value it replaced):\n${listLines(input.changes, (change) =>
        `- ${quoted(change.layer)} (data-oid ${quoted(change.oid)}): ${quoted(change.property)}: ${quoted(change.value)} over ${quoted(change.replaced.value)} from ${from(change.replaced)}`)
        .join("\n")}`,
    ].join("\n"),
  };
}

/** The warnings of a page, all at once. */
export function designWarningsBrief(directory: string, findings: readonly DesignLintViolationWire[]): DesignAgentBrief {
  const warnings = `${findings.length} ${findings.length === 1 ? "warning" : "warnings"}`;
  return {
    label: `Fix ${warnings} in the design`,
    text: [
      `Fix ${findings.length === 1 ? "this warning" : `these ${warnings}`} in the Design directory ${quoted(directory)}:`,
      ...listLines(findings, ({ file, line, oid, ruleId, message, fix }) =>
        `- ${quoted(file)} line ${line}${oid ? ` (data-oid ${quoted(oid)})` : ""}, ${quoted(ruleId)}: ${quoted(message)}${fix ? ` ${quoted(fix)}` : ""}`),
      "Keep the look, except where a warning is about the look itself. Then run `design validate`, and tell me what you changed and what is left. Do not stage or commit.",
      CODE_RULE,
    ].join("\n"),
  };
}

const where = (directory: string, frame: string, title: string) =>
  `the component ${quoted(title)} (${quoted(frame)})${directory ? ` in the Design directory ${quoted(directory)}` : ""}`;

/** "Ask agent to change options": a person only adjusts options; the agent
 * adds, removes or reshapes them. */
export function designComponentOptionsBrief(input: { directory: string; frame: string; title: string }): DesignAgentBrief {
  return {
    label: `Change the options of ${inline(input.title)}`,
    text: [
      `I want to change the options of ${where(input.directory, input.frame, input.title)}. Ask me what to change first.`,
      'Follow "Change a component\'s options" in the Zeros Design skill. Do not stage or commit.',
      CODE_RULE,
    ].join("\n"),
  };
}

/** "Ask agent to add a control": from an instance or one of its layers, a
 * brief for the main, which owns its controls. */
export function designComponentAddControlBrief(input: { directory: string; file: string; title: string; layer?: { id: string; name: string } }): DesignAgentBrief {
  const layer = input.layer ? ` for its layer ${quoted(input.layer.name)} (data-oid ${quoted(input.layer.id)})` : "";
  return {
    label: `Add a control to ${inline(input.title)}`,
    text: [
      `I want to add a control to ${where(input.directory, input.file, input.title)}${layer}. Ask me what it should change first.`,
      'Follow "Change a component\'s options" in the Zeros Design skill. Do not stage or commit.',
      CODE_RULE,
    ].join("\n"),
  };
}

/** "Create component" in the panel header: the agent turns a frame, or a
 * layer in it, into a main component. */
export function designCreateComponentBrief(input: { directory: string; file: string; title: string; layer?: { id: string; name: string } }): DesignAgentBrief {
  // Not `where()`: that names a component, and this frame is not one yet.
  const frame = `the frame ${quoted(input.title)} (${quoted(input.file)} in the Design directory ${quoted(input.directory)})`;
  const subject = input.layer
    ? `the layer ${quoted(input.layer.name)} (data-oid ${quoted(input.layer.id)}) in ${frame}`
    : frame;
  return {
    label: `Make ${inline(input.layer?.name ?? input.title)} a component`,
    text: [
      `I want to make ${subject} a component. Ask me its name and which parts should be options first.`,
      'Follow "Components" in the Zeros Design skill and "Components with options" in its format reference. Do not stage or commit.',
      CODE_RULE,
    ].join("\n"),
  };
}

/** A value written with a CSS function on a layer with no CSS tab (a
 * component's): the agent changes it in source. */
export function designComputedValueBrief(input: {
  directory: string;
  frame: string;
  layer: string;
  nodeId: string;
  property: string;
  /** The field's name in the panel, for the chat label. */
  label: string;
  /** The value as written. */
  value: string;
}): DesignAgentBrief {
  return {
    label: `Change ${inline(input.label)} on ${inline(input.layer)}`,
    text: [
      `In the frame ${quoted(input.frame)} in the Design directory ${quoted(input.directory)}, the layer ${quoted(input.layer)} (data-oid ${quoted(input.nodeId)}) shows ${quoted(input.property)}: ${quoted(input.value)}, written with a CSS function, so the properties panel cannot edit it. Ask me what to change first.`,
      "Change it in the source without changing how other layers look, and tell me what you changed. Do not stage or commit.",
      CODE_RULE,
    ].join("\n"),
  };
}

/** A value a control sets on a main's layer: the agent changes the control
 * or how the main reads it; the panel never writes over it. */
export function designControlBoundValueBrief(input: {
  directory: string;
  file: string;
  title: string;
  layer: string;
  nodeId: string;
  property: string;
  /** The field's name in the panel, for the chat label. */
  label: string;
  /** The labels of the controls that set it. */
  controls: readonly string[];
}): DesignAgentBrief {
  const names = input.controls.map(quoted);
  const controls = names.length === 1
    ? `the control ${names[0]}`
    : `the controls ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return {
    label: `Change ${inline(input.label)} on ${inline(input.title)}`,
    text: [
      `In the main component ${quoted(input.title)} (${quoted(input.file)} in the Design directory ${quoted(input.directory)}), ${controls} set ${quoted(input.property)} on the layer ${quoted(input.layer)} (data-oid ${quoted(input.nodeId)}), so the properties panel does not edit it. Ask me what to change first.`,
      'Change the control or how the main reads it, following "Change a component\'s options" in the Zeros Design skill. Do not stage or commit.',
      CODE_RULE,
    ].join("\n"),
  };
}

/** "Ask agent to fix": options that could not be applied. */
export function designComponentOptionsFixBrief(input: {
  directory: string;
  frame: string;
  title: string;
  shows: "last-good" | "defaults" | "nothing";
  problems: readonly { line: number; message: string }[];
}): DesignAgentBrief {
  const shows = input.shows === "last-good" ? "its last good render" : input.shows === "nothing" ? "nothing in its place" : "the component's defaults";
  return {
    label: `Fix the options of ${inline(input.title)}`,
    text: [
      `The options of ${where(input.directory, input.frame, input.title)} could not be applied; the frame shows ${shows}.${input.problems.length ? "" : " Run design validate to see why."}`,
      ...(input.problems.length
        ? ["Problems:", ...listLines(input.problems, (problem) => `- line ${problem.line}: ${quoted(problem.message)}`)]
        : []),
      'Follow "Fix a component\'s options" in the Zeros Design skill. Do not stage or commit.',
      CODE_RULE,
    ].join("\n"),
  };
}

const DESIGN_SYSTEM_PROCEDURE = 'Follow "Set up the design system" in the Zeros Design skill';

/** Write, or bring up to date, the design-system folder of a Design directory. */
export function designSystemSetupBrief(directory: string, existing: boolean): DesignAgentBrief {
  const folder = `${directory}/design-system`;
  return {
    label: existing ? "Update the design system from this repo" : "Set up the design system from this repo",
    text: [
      `${existing ? "Update" : "Set up"} the design system for the Design directory ${quoted(directory)} in ${quoted(folder)}.`,
      `${DESIGN_SYSTEM_PROCEDURE}: read this repository's tokens, themes, type styles and components, write README.md, tokens.json (every token with a value per theme and a usage note) and one folder per component with README.md and preview.html, and tell me what you found and anything I need to decide.`,
      CODE_RULE,
    ].join("\n"),
  };
}

/** Add a section the design system has nothing in yet, such as Shadows. */
export function designSystemAddBrief(input: { directory: string; section: string }): DesignAgentBrief {
  return {
    label: `Add ${inline(input.section)} to the design system`,
    text: [
      `I want to add ${quoted(input.section)} to the design system ${quoted(`${input.directory}/design-system`)}. Read what this repository already uses for it and ask me what should go in before you edit.`,
      `${DESIGN_SYSTEM_PROCEDURE}: keep tokens.json, the component READMEs and the application's own token files in step.`,
      CODE_RULE,
    ].join("\n"),
  };
}

/** Change one part of the design system: a token, a scale or a component. */
export function designSystemChangeBrief(input: { directory: string; section: string; item?: string }): DesignAgentBrief {
  const target = input.item ? `${quoted(input.item)} in ${quoted(input.section)}` : quoted(input.section);
  return {
    label: `Change ${inline(input.item ?? input.section)} in the design system`,
    text: [
      `I want to change ${target} in the design system ${quoted(`${input.directory}/design-system`)}. Ask me what should change before you edit.`,
      `${DESIGN_SYSTEM_PROCEDURE}: keep tokens.json, the component READMEs and the application's own token files in step.`,
      CODE_RULE,
    ].join("\n"),
  };
}
