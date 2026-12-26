import { createHash } from "node:crypto";
import path from "node:path";

import { parse, parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import postcss, { type AtRule } from "postcss";
import { sharedDesignParse } from "./shared-parse";

import { applyDesignPartStyleOverrides, assertDesignComponentDefinitionIdentities, designInstanceRootBody, designPartStyleOverrides, DESIGN_PART_STYLE_ATTRIBUTE_PREFIX, isDesignTextLink,
  rebaseDesignCssReferences, rebaseDesignHtmlReferences } from "@zeros/design-web";
import { DESIGN_SLOT_ATTRIBUTE, designComponentBodySlotShape, designInstanceSlottedLayers, designSlotOptionElement, isDesignSlotName,
  withDesignSlotOptions } from "@zeros/design-web/component-slots";
import { showDesignComponentState } from "@zeros/design-web/component-states";
import {
  ComponentExpressionError,
  componentExpressionScope,
  componentOptionCss,
  componentOptionPropertyNames,
  componentOptionValues,
  componentIgnoresAttribute,
  componentInheritedValues,
  componentOptionNameProblem,
  componentStateVariantOf,
  readComponentDeclaration,
  COMPONENT_VARIANT_ATTRIBUTE,
  type ComponentDeclaration,
  type ComponentDeclarationElement,
  type ComponentOptionProblem,
} from "@zeros/design-core/components";

import { DESIGN_COMPONENT_RECORD_LIMITS, DESIGN_FRAME_INSTANCE_LIMITS, designComponentRecordWithinLimits, designFrameInstanceComponentSchema,
  type DesignFrameInstances } from "@zeros/protocol/design-catalog";
import {
  ComponentTemplateError,
  createComponentTemplateBudget,
  designComponentSummaryOf,
  renderComponentTemplate,
  type ComponentTemplateBudget,
  type DesignComponentSummary,
} from "@zeros/design-web/component-template";

type SafeRegularFileProblem = "missing" | "outside" | "link" | "too-large" | "unreadable";

export interface ComponentHost {
  readSnapshotText?(file: string): Promise<string | null>;
  realpath(path: string): Promise<string>;
  designDirectoryNameFor(root: string): string;
  readSafeRegularFile(root: string, target: string, limit: number): Promise<{ body: Buffer; size: number } | null>;
  diagnoseSafeRegularFile(root: string, target: string, limit: number): Promise<SafeRegularFileProblem>;
  registry(root: string): Promise<ReadonlyMap<string, string>>;
  rememberDesignComponentRender(root: string, file: string, html: string): void;
  lastGoodDesignComponentRender(root: string, file: string): string | undefined;
}

const MAX_COMPONENTS_PER_FRAME = 1_024;
const MAX_COMPONENT_BYTES = 512 * 1024;
export const MAX_DESIGN_COMPONENT_BYTES = MAX_COMPONENT_BYTES;
const MAX_COMPONENT_SOURCE_BYTES_PER_FRAME = 16 * 1024 * 1024;
const MAX_EXPANSION_BYTES = 2 * 1024 * 1024;
const MAX_EXPANSION_DEPTH = 8;
const MAX_EXPANSION_INSTANCES = 2_048;
const MAX_EXPANSION_WORK = 32 * 1024 * 1024;
const MAX_COMPONENT_DIAGNOSTICS = 128;
const REFUSAL_REASONS: Record<Exclude<SafeRegularFileProblem, "missing">, string> = {
  link: "it is a symbolic link, which Zeros does not follow",
  outside: "it resolves outside the Design folder",
  "too-large": `it is over ${MAX_COMPONENT_BYTES / 1024} KiB`,
  unreadable: "it is not a readable file",
};

class ComponentBudgetExceeded extends Error {
  constructor() { super("Component expansion exceeded its work or output limit."); }
}

class ExpansionBudget {
  remaining = MAX_EXPANSION_WORK;
  instances = 0;
  charge(characters: number): void {
    this.remaining -= characters;
    if (this.remaining < 0) throw new ComponentBudgetExceeded();
  }
  output(size: number): void {
    if (size > MAX_EXPANSION_BYTES) throw new ComponentBudgetExceeded();
  }
}

interface ComponentDefinition {
  name: string;
  body: string;
  styles: string[];
  /** Set for a component with options or a registered frame: its markup is
   * a template and its inner layers carry data-zd-part. Absent for a plain
   * components/<name>.html, which expands exactly as it always has. */
  template?: {
    /** Design-root-relative file the definition came from. */
    file: string;
    declaration: ComponentDeclaration;
    /** The definition's own stylesheet links, as written in its file. */
    links: string[];
    /** What the Style panel shows for its instances; read on first use. */
    summary?: () => DesignComponentSummary | null;
    /** The main's html and body style attributes and body classes, for a linked frame copy. */
    documentStyles?: { html?: string; body?: string; bodyClass?: string };
  };
  /** A plain definition's slots: each attribute slot an option may name,
   * with its fallback text, and whether it has a default slot. */
  slots?: { options: { name: string; fallback: string }[]; content: boolean };
}

export type DesignComponentExpansionCode =
  | "component-invalid"
  | "component-option-invalid"
  | "component-expression-invalid"
  | "component-value-invalid";

export interface DesignComponentExpansionError {
  component: string;
  message: string;
  /** Set on diagnostics about options and templates; plain component
   * diagnostics keep their original shape. */
  code?: DesignComponentExpansionCode;
  severity?: "error" | "warning";
  /** The file the problem is in, when it is not the frame itself. */
  file?: string;
  /** Where in that file. */
  offset?: number;
  /** The line of `offset` in `file`, for a file the caller has not read. */
  line?: number;
  /** The frame's own instance whose values the problem is about. */
  oid?: string;
}

export interface DesignComponentExpansion {
  html: string;
  usedComponents: string[];
  errors: DesignComponentExpansionError[];
  /** Some options could not be applied: an instance shows its defaults, or
   * nothing when those fail too. Absent when every option applied. */
  optionsFailed?: true;
  /** Something renders nothing where its options failed: the frame's own
   * template (its body is empty), or an instance whose defaults failed too. */
  showsNothing?: { main: boolean; instances: boolean };
  /** Names whose source is there but cannot be used; `errors` says why. */
  unavailable?: readonly string[];
  /** Registered names whose frame file is gone, to the file they name. */
  missing?: ReadonlyMap<string, string>;
}

export interface DesignComponentExpansionOptions {
  /** Registered frame components, name to file; read from the canvas when absent. */
  registry?: ReadonlyMap<string, string>;
  /** The variant a main component frame shows. Personal view state. */
  variant?: string | null;
}

/** What an expansion learned about the frame's own instances. */
export interface DesignComponentExpansionUsage {
  templated: boolean;
  /** Kept in Maps while a frame expands: layer ids and component names are
   * authored text, and a plain object would take "__proto__" as its
   * prototype. */
  instances?: {
    components: Map<string, DesignFrameInstances["components"][string]>;
    hosts: Map<string, DesignFrameInstances["hosts"][string]>;
  };
}

/** Names every object already answers to: never a key of a reported record. */
const INHERITED_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

type ParentNode =
  | DefaultTreeAdapterTypes.Document
  | DefaultTreeAdapterTypes.DocumentFragment
  | DefaultTreeAdapterTypes.Element;

function elements(node: ParentNode): DefaultTreeAdapterTypes.Element[] {
  const result: DefaultTreeAdapterTypes.Element[] = [];
  const pending: Array<{ node: ParentNode; index: number }> = [{ node, index: 0 }];
  while (pending.length) {
    const current = pending[pending.length - 1]!;
    const child = current.node.childNodes[current.index++];
    if (!child) { pending.pop(); continue; }
    if ("tagName" in child) {
      if (result.length >= 50_000) throw new ComponentBudgetExceeded();
      result.push(child);
      pending.push({ node: child, index: 0 });
    }
  }
  return result;
}

function innerSource(
  source: string,
  element: DefaultTreeAdapterTypes.Element,
): string {
  const location = element.sourceCodeLocation;
  if (!location?.startTag || !location.endTag) return "";
  return source.slice(location.startTag.endOffset, location.endTag.startOffset);
}

function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function stripDefinitionOids(source: string): string {
  return source.replace(/\s+data-oid\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

/** A template wrapper's content is drawn in its place, so the instances in it
 * need their definitions; a data-zd-options template's zd-option tags do not. */
function elementsThroughWrappers(node: ParentNode): DefaultTreeAdapterTypes.Element[] {
  const result: DefaultTreeAdapterTypes.Element[] = [];
  const pending: ParentNode[] = [node];
  while (pending.length) {
    for (const element of elements(pending.pop()!)) {
      if (result.length >= 50_000) throw new ComponentBudgetExceeded();
      result.push(element);
      if (element.tagName === "template" && element.attrs.some((attribute) => attribute.name === "data-zd-if" || attribute.name === "data-zd-for"))
        pending.push((element as DefaultTreeAdapterTypes.Template).content);
    }
  }
  return result;
}

function referencedComponentNames(node: ParentNode): string[] {
  return [
    ...new Set(
      elementsThroughWrappers(node)
        .filter((element) => element.tagName.startsWith("zd-"))
        .map((element) => element.tagName.slice(3))
        .filter((name) => /^[a-z][a-z0-9-]*$/.test(name)),
    ),
  ];
}

async function loadDefinitions(host: ComponentHost,
  workspacePath: string,
  frameSource: string,
  sources: Readonly<Record<string, string>> | undefined,
  registry: ReadonlyMap<string, string>,
): Promise<{
  definitions: Map<string, ComponentDefinition>;
  errors: DesignComponentExpansionError[];
  /** Names whose source exists but could not be used; their instances are
   * reported through errors, not as missing components. */
  unavailable: Set<string>;
  /** Registered names whose frame file is gone, to the file they name. */
  missing: Map<string, string>;
}> {
  const errors: DesignComponentExpansionError[] = [];
  const unavailable = new Set<string>();
  const missing = new Map<string, string>();
  const designRoot = path.join(
    workspacePath,
    ...host.designDirectoryNameFor(workspacePath).split("/"),
  );
  const directory = path.join(designRoot, "components");
  let canonicalDirectory: string | null;
  try {
    canonicalDirectory = sources ? directory : await host.realpath(directory);
  } catch {
    canonicalDirectory = null;
  }
  let canonicalDesignRoot: string;
  try {
    canonicalDesignRoot = sources ? designRoot : await host.realpath(designRoot);
  } catch {
    return { definitions: new Map(), errors, unavailable: new Set(referencedComponentNames(sharedDesignParse(frameSource) ?? parse(frameSource))), missing };
  }
  // A components/ folder that resolves elsewhere is read from nowhere, but
  // its definitions are still reported as refused rather than missing.
  const escapes = canonicalDirectory !== null && !canonicalDirectory.startsWith(`${canonicalDesignRoot}${path.sep}`);
  if (escapes) canonicalDirectory = null;
  if (!canonicalDirectory && !escapes && registry.size === 0) return { definitions: new Map(), errors, unavailable, missing };

  const frameDocument = sharedDesignParse(frameSource) ?? parse(frameSource);
  const pending = referencedComponentNames(frameDocument);
  const scheduled = new Set(pending);
  const definitions = new Map<string, ComponentDefinition>();
  let totalSourceBytes = 0;
  for (let index = 0; index < pending.length; index += 1) {
    const name = pending[index]!;
    if (index >= MAX_COMPONENTS_PER_FRAME) {
      errors.push({
        component: name,
        message: `A frame may reference at most ${MAX_COMPONENTS_PER_FRAME} component definitions.`,
      });
      for (const rest of pending.slice(index)) unavailable.add(rest);
      break;
    }
    const readSource = async (root: string | null, target: string, relative: string) => {
      if (sources) {
        const captured = sources[relative] ?? await host.readSnapshotText?.(relative) ?? undefined;
        return captured === undefined ? null : { body: Buffer.from(captured), size: Buffer.byteLength(captured) };
      }
      return root ? host.readSafeRegularFile(root, target, MAX_COMPONENT_BYTES) : null;
    };
    const registered = registry.get(name);
    // Reads use the checkout's own path spelling, the one read sets record and
    // worktree changes report; the reader confines each file to the real
    // Design root when it opens it.
    const legacyPath = path.join(directory, `${name}.html`);
    const legacy = await readSource(canonicalDirectory && designRoot, legacyPath, `components/${name}.html`);
    if (registered && legacy) {
      errors.push({
        component: name,
        code: "component-invalid",
        message: `zd-${name} is both a registered frame (${registered}) and components/${name}.html; rename one.`,
      });
      unavailable.add(name);
      continue;
    }
    // Only a file that is gone leaves its instances missing; one that is
    // there but refused (a link, too large, not a file) is reported as such.
    const refusal = async (target: string, read: { size: number } | null) =>
      read ? (read.size > MAX_COMPONENT_BYTES ? "too-large" : null)
        : sources ? "missing" : await host.diagnoseSafeRegularFile(designRoot, target, MAX_COMPONENT_BYTES);
    const registeredPath = registered && path.join(designRoot, ...registered.split("/"));
    const safe = registeredPath ? await readSource(designRoot, registeredPath, registered) : legacy;
    const refused = await refusal(registeredPath || legacyPath, safe);
    if (refused === "missing") {
      if (registered) missing.set(name, registered);
      continue;
    }
    if (refused) {
      errors.push(registered
        ? { component: name, code: "component-invalid", file: registered,
          message: `The frame registered as zd-${name} (${registered}) cannot be used: ${REFUSAL_REASONS[refused]}.` }
        : { component: name, message: `Component zd-${name}'s definition components/${name}.html cannot be used: ${REFUSAL_REASONS[refused]}.` });
      unavailable.add(name);
      continue;
    }
    if (!safe) continue;
    if (totalSourceBytes + safe.size > MAX_COMPONENT_SOURCE_BYTES_PER_FRAME) {
      errors.push({
        component: name,
        message:
          "Referenced component source exceeded the 16 MiB per-frame limit.",
      });
      for (const rest of pending.slice(index)) unavailable.add(rest);
      break;
    }
    totalSourceBytes += safe.size;
    const analyzed = analyzedDefinition(name, registered, safe.body.toString("utf8"));
    for (const nestedName of analyzed.nested) {
      if (!scheduled.has(nestedName)) {
        scheduled.add(nestedName);
        pending.push(nestedName);
      }
    }
    for (const error of analyzed.errors) errors.push({ ...error });
    // Expansion rebases body and styles in place; the remembered analysis
    // stays as read.
    definitions.set(name, { ...analyzed.definition, styles: [...analyzed.definition.styles],
      ...(analyzed.definition.template ? { template: { ...analyzed.definition.template } } : {}) });
  }
  return { definitions, errors, unavailable, missing };
}

interface AnalyzedDefinition {
  nested: readonly string[];
  errors: readonly DesignComponentExpansionError[];
  definition: ComponentDefinition;
}

// Every host frame placing a component reads the same definition file; its
// analysis depends only on these bytes and how the file is registered, so one
// analysis (and the summary it reads lazily) serves them all. Entries are keyed
// by a digest; each retains one copy of the source, through its slices and the
// summary, so its size bounds the entry.
const ANALYZED_DEFINITION_LIMITS = { entries: 256, bytes: 16 * 1024 * 1024 };
const analyzedDefinitions = new Map<string, { analyzed: AnalyzedDefinition; bytes: number }>();
let analyzedDefinitionBytes = 0;

function analyzedDefinition(name: string, registered: string | undefined, source: string): AnalyzedDefinition {
  const key = `${name}\0${registered ?? ""}\0${createHash("sha256").update(source).digest("hex")}`;
  const remembered = analyzedDefinitions.get(key);
  if (remembered) {
    analyzedDefinitions.delete(key);
    analyzedDefinitions.set(key, remembered);
    return remembered.analyzed;
  }
  const analyzed = analyzeDefinition(name, registered, source);
  const bytes = source.length * 2;
  if (bytes > ANALYZED_DEFINITION_LIMITS.bytes) return analyzed;
  analyzedDefinitions.set(key, { analyzed, bytes });
  analyzedDefinitionBytes += bytes;
  for (const [oldest, entry] of analyzedDefinitions) {
    if (analyzedDefinitions.size <= ANALYZED_DEFINITION_LIMITS.entries && analyzedDefinitionBytes <= ANALYZED_DEFINITION_LIMITS.bytes) break;
    analyzedDefinitions.delete(oldest);
    analyzedDefinitionBytes -= entry.bytes;
  }
  return analyzed;
}

export function resetDesignComponentDefinitionsForTests(): void {
  analyzedDefinitions.clear();
  analyzedDefinitionBytes = 0;
}

/** Why components/<name>.html cannot be used as written, as lint reports it. */
export function designComponentDefinitionProblems(name: string, source: string): string[] {
  return analyzeDefinition(name, undefined, source).errors.map((error) => error.message);
}

function analyzeDefinition(name: string, registered: string | undefined, source: string): AnalyzedDefinition {
  const errors: DesignComponentExpansionError[] = [];
  const parseErrors: Array<{ code: string }> = [];
  const document = parse(source, {
    sourceCodeLocationInfo: true,
    onParseError: (error) => { if (!parseErrors.length) parseErrors.push(error); },
  });
  const nested = referencedComponentNames(document);
  if (parseErrors.length > 0) {
    errors.push({
      component: name,
      message: `Component zd-${name} contains invalid HTML (${parseErrors[0]!.code}).`,
    });
  }
  const unsafeElement = elements(document).find(
    (element) =>
      element.tagName === "script" ||
      element.attrs.some((attribute) => /^on/i.test(attribute.name)),
  );
  if (unsafeElement) {
    errors.push({
      component: name,
      message: `Component zd-${name} must contain HTML and CSS only; scripts and event handlers are not allowed.`,
    });
  }
  if (
    !registered &&
    elements(document).some((element) =>
      element.attrs.some((attribute) => attribute.name === "data-oid"),
    )
  ) {
    errors.push({
      component: name,
      message: `Component zd-${name} must not declare data-oid values; the authored instance owns selection.`,
    });
  }
  // Pre-Foundation component files had no definition-local IDs. Preserve
  // those files as a compatibility shape; once a definition declares any
  // data-zid (and for every component.create operation), require the complete
  // all-elements identity contract rather than accepting a partial upgrade.
  const declaresDefinitionIdentity = elements(document).some((element) =>
    element.attrs.some((attribute) => attribute.name === "data-zid"),
  );
  if (declaresDefinitionIdentity) {
    try {
      assertDesignComponentDefinitionIdentities(source);
    } catch (error) {
      errors.push({
        component: name,
        message:
          error instanceof Error
            ? error.message
            : `Component zd-${name} has invalid definition-local identity.`,
      });
    }
  }
  const externalReference = elements(document).some((element) =>
    element.attrs.some(
      (attribute) =>
        ["href", "src", "action", "poster"].includes(attribute.name) &&
        (attribute.value.startsWith("/") ||
          attribute.value.startsWith("//") ||
          /^[a-z][a-z0-9+.-]*:/i.test(attribute.value)) &&
        !isDesignTextLink(element, attribute),
    ),
  );
  if (externalReference) {
    errors.push({
      component: name,
      message: `Component zd-${name} must use only relative references inside Zeros Design/.`,
    });
  }
  const body = elements(document).find(
    (element) => element.tagName === "body",
  );
  if (!body) {
    errors.push({
      component: name,
      message: `Component zd-${name} is missing a body element.`,
    });
  }
  const styles = elements(document)
    .filter((element) => element.tagName === "style")
    .map((element) => innerSource(source, element));
  const declared = declarationElementsOf(document);
  if (registered || declared) {
    const file = registered ?? `components/${name}.html`;
    const slots = body ? designComponentBodySlotShape(innerSource(source, body)).names : [];
    const read = readDeclaration(withDesignSlotOptions(declared ?? [], slots, (slot) => ({ ...designSlotOptionElement(slot), offset: 0, nested: false })),
      name, file, errors, source);
    let summary: DesignComponentSummary | null | undefined;
    return { nested, errors, definition: {
      name,
      body: body ? innerSource(source, body) : "",
      styles,
      template: { file, declaration: read, links: stylesheetLinksOf(document), documentStyles: documentStylesOf(document, body),
        summary: () => (summary === undefined ? (summary = designComponentSummaryOf(source)) : summary) },
    } };
  }
  // Keep the safe remainder previewable even when lint found an invalid
  // definition. The composed-frame sanitizer and CSP remain the rendering
  // boundary, while component-invalid stays a blocking save/PR diagnostic;
  // dropping the whole definition here would hide useful repair context.
  const plain = slotDefinitionBody(body ? innerSource(source, body) : "", declaresDefinitionIdentity);
  return { nested, errors, definition: { name, body: plain.body, styles, slots: plain.slots } };
}

function textOf(node: ParentNode): string {
  let text = "";
  for (const child of node.childNodes) {
    if (child.nodeName === "#text") text += (child as DefaultTreeAdapterTypes.TextNode).value;
    else if ("tagName" in child) text += textOf(child);
  }
  return text;
}

/** A plain definition's body as its instances draw it: a definition-local
 * data-zid names the layer as the instance's part, as a templated
 * definition's does. */
function slotDefinitionBody(body: string, identified: boolean): { body: string; slots: NonNullable<ComponentDefinition["slots"]> } {
  const fragment = parseFragment(body, { sourceCodeLocationInfo: true });
  const options: { name: string; fallback: string }[] = [];
  let content = false;
  const identities: number[] = [];
  for (const element of elements(fragment)) {
    if (element.tagName === "slot") {
      const name = element.attrs.find((attribute) => attribute.name === "data-zd-attr")?.value;
      if (!name) content = true;
      else if (!componentOptionNameProblem(name) && !options.some((option) => option.name === name)) options.push({ name, fallback: textOf(element) });
    }
    const identity = identified ? element.sourceCodeLocation?.attrs?.["data-zid"] : undefined;
    if (identity) identities.push(identity.startOffset);
  }
  let marked = body;
  for (const offset of identities.sort((left, right) => right - left))
    marked = `${marked.slice(0, offset)}data-zd-part${marked.slice(offset + "data-zid".length)}`;
  return { body: stripDefinitionOids(marked), slots: { options, content } };
}

/** The <zd-option>, <zd-derive> and <zd-variant> lines of a file's
 * <template data-zd-options>, or null when the file declares none. */
function declarationElementsOf(document: ParentNode): (ComponentDeclarationElement & { nested: boolean })[] | null {
  // Declared in <head> only, where the fast check looks.
  const head = elements(document).find((element) => element.tagName === "head");
  const template = head?.childNodes.find(
    (child) => "tagName" in child && child.tagName === "template" && child.attrs.some((attribute) => attribute.name === "data-zd-options"),
  ) as DefaultTreeAdapterTypes.Template | undefined;
  if (!template) return null;
  const declared: (ComponentDeclarationElement & { nested: boolean })[] = [];
  const visit = (node: ParentNode, nested: boolean) => {
    for (const child of node.childNodes) {
      if (!("tagName" in child)) continue;
      declared.push({
        tag: child.tagName,
        attributes: child.attrs.map((attribute) => ({ name: attribute.name, value: attribute.value })),
        offset: child.sourceCodeLocation?.startOffset ?? 0,
        nested,
      });
      if (declared.length > 1_024) throw new ComponentBudgetExceeded();
      visit(child, true);
    }
  };
  visit(template.content, false);
  return declared;
}

const lineOf = (source: string, offset: number) => source.slice(0, offset).split("\n").length;

function readDeclaration(
  declared: readonly (ComponentDeclarationElement & { nested: boolean })[],
  component: string,
  file: string,
  errors: DesignComponentExpansionError[],
  source: string,
): ComponentDeclaration {
  const nested = declared.find((element) => element.nested);
  if (nested) {
    const parent = declared[declared.indexOf(nested) - 1];
    errors.push({
      component,
      code: "component-option-invalid",
      file,
      offset: parent?.offset ?? nested.offset,
      line: lineOf(source, parent?.offset ?? nested.offset),
      message: `Close each <${parent?.tag ?? nested.tag}> with </${parent?.tag ?? nested.tag}>; it cannot hold other elements.`,
    });
  }
  const { declaration, problems } = readComponentDeclaration(declared.filter((element) => !element.nested));
  for (const problem of problems)
    errors.push({ component, code: "component-option-invalid", file, message: problem.message,
      ...(problem.offset !== undefined ? { offset: problem.offset, line: lineOf(source, problem.offset) } : {}), ...(problem.severity === "warning" ? { severity: "warning" as const } : {}) });
  return declaration;
}

export function designComponentVariantFromSource(
  source: string,
  variantName: string,
): ComponentDeclaration["variants"][number] | null {
  const document = sharedDesignParse(source) ?? parse(source, { sourceCodeLocationInfo: true });
  const declared = declarationElementsOf(document);
  if (!declared) return null;
  const declaration = readDeclaration(declared, "", "", [], source);
  return declaration.variants.find((variant) => variant.name === variantName) ?? null;
}

function stylesheetLinksOf(document: ParentNode): string[] {
  return elements(document)
    .filter((element) => element.tagName === "link" &&
      element.attrs.some((attribute) => attribute.name === "rel" && attribute.value.split(/\s+/).some((part) => part.toLowerCase() === "stylesheet")))
    .map((element) => element.attrs.find((attribute) => attribute.name === "href")?.value ?? "")
    .filter((href) => href !== "" && !href.startsWith("/") && !/^[a-z][a-z0-9+.-]*:/i.test(href));
}

function hasComponentAncestor(
  element: DefaultTreeAdapterTypes.Element,
): boolean {
  let parent = element.parentNode;
  while (parent && "tagName" in parent) {
    if (parent.tagName.startsWith("zd-")) return true;
    parent = parent.parentNode;
  }
  return false;
}

/** Place an instance's children in its definition's slots. A frame the
 * definition marks data-zd-slot="<name>" takes the children named for it
 * (slot="<name>") in place of what it holds; a bare <slot> takes meaningful
 * remaining content or its fallback; <slot data-zd-attr> shows an attribute's text. */
function fillSlots(
  definitionBody: string,
  instanceSource: string,
  instance: DefaultTreeAdapterTypes.Element,
  budget: ExpansionBudget,
): string {
  budget.charge(definitionBody.length);
  const fragment = parseFragment(definitionBody, {
    sourceCodeLocationInfo: true,
  });
  const attributes = new Map(
    instance.attrs.map((attribute) => [attribute.name, attribute.value]),
  );
  const all = elements(fragment);
  const named = new Map<string, DefaultTreeAdapterTypes.Element>();
  if (definitionBody.includes(DESIGN_SLOT_ATTRIBUTE)) {
    for (const element of all) {
      const name = element.attrs.find((attribute) => attribute.name === DESIGN_SLOT_ATTRIBUTE)?.value;
      // A slot inside a nested instance belongs to that instance.
      if (name && isDesignSlotName(name) && !named.has(name) && element.sourceCodeLocation?.startTag && element.sourceCodeLocation.endTag &&
        !hasComponentAncestor(element)) named.set(name, element);
    }
  }
  const taken = new Map<string, string>();
  let rest = "";
  let restHasContent = false;
  const hasSlotContent = (child: DefaultTreeAdapterTypes.ChildNode) =>
    "value" in child ? Boolean(child.value.trim()) : "tagName" in child;
  for (const child of named.size ? instance.childNodes : []) {
    const location = child.sourceCodeLocation;
    if (!location) continue;
    const text = instanceSource.slice(location.startOffset, location.endOffset);
    const slot = "tagName" in child ? child.attrs.find((attribute) => attribute.name === "slot")?.value : undefined;
    if (slot && named.has(slot)) taken.set(slot, (taken.get(slot) ?? "") + text);
    else {
      rest += text;
      if (hasSlotContent(child)) restHasContent = true;
    }
  }
  const instanceChildren = taken.size ? rest : innerSource(instanceSource, instance);
  const hasInstanceContent = taken.size ? restHasContent : instance.childNodes.some(hasSlotContent);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const filled: Array<{ start: number; end: number }> = [];
  for (const [name, slot] of named) {
    const text = taken.get(name);
    const location = slot.sourceCodeLocation!;
    const start = location.startTag!.endOffset, end = location.endTag!.startOffset;
    if (text === undefined || filled.some((range) => range.start <= start && end <= range.end)) continue;
    edits.push({ start, end, text });
    filled.push({ start, end });
  }
  for (const slot of all) {
    const location = slot.sourceCodeLocation;
    if (slot.tagName !== "slot" || !location || filled.some((range) => range.start <= location.startOffset && location.endOffset <= range.end)) continue;
    const attributeName = slot.attrs.find(
      (attribute) => attribute.name === "data-zd-attr",
    )?.value;
    const fallback = innerSource(definitionBody, slot);
    const text = attributeName
      ? attributes.has(attributeName)
        ? escapeText(attributes.get(attributeName) ?? "")
        : fallback
      : hasInstanceContent ? instanceChildren : `${fallback}${instanceChildren.trim()}`;
    edits.push({ start: location.startOffset, end: location.endOffset, text });
  }
  let result = definitionBody;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    budget.charge(result.length + edit.text.length);
    budget.output(Buffer.byteLength(result) - Buffer.byteLength(result.slice(edit.start, edit.end)) + Buffer.byteLength(edit.text));
    result = `${result.slice(0, edit.start)}${edit.text}${result.slice(edit.end)}`;
  }
  return result;
}

const PSEUDO_ELEMENT_TAIL = /(?:::[\w-]+(?:\([^()]*\))?|:(?:before|after|first-line|first-letter)(?![\w-]))(?::[\w-]+(?:\([^()]*\))?)*$/i;
const scopedStyles = new Map<string, string>();

function documentStylesOf(document: DefaultTreeAdapterTypes.Document, body: DefaultTreeAdapterTypes.Element | undefined) {
  const html = document.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === "html");
  const style = (element: DefaultTreeAdapterTypes.Element | undefined) =>
    element?.attrs.find((attribute) => attribute.name === "style")?.value.trim() || undefined;
  const bodyClass = body?.attrs.find((attribute) => attribute.name === "class")?.value.trim() || undefined;
  const result = { html: style(html), body: style(body), bodyClass };
  return result.html || result.body || result.bodyClass ? result : undefined;
}

/** A linked frame copy's body takes its main's body classes, so page rules
 * written for them (a centering stage) lay the copy out as the main. */
const CLASS_ATTRIBUTE = "class";
const CLASS_ATTRIBUTE_PATTERN = new RegExp(`\\s${CLASS_ATTRIBUTE}\\s*=\\s*"([^"]*)"`, "i");

function withBodyClass(html: string, classes: string): string {
  return html.replace(/<body\b([^>]*)>/i, (tag, attributes: string) => {
    const existing = CLASS_ATTRIBUTE_PATTERN.exec(attributes);
    const merged = [...new Set([...(existing?.[1] ?? "").split(/\s+/), ...classes.split(/\s+/)].filter(Boolean))].join(" ")
      .replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    const attribute = ` ${CLASS_ATTRIBUTE}="${merged}"`;
    return existing ? tag.replace(existing[0], attribute) : `<body${attributes}${attribute}>`;
  });
}

/** The registered main a frame is a linked copy of: its body's one layer is
 * that main's host, marked as the frame's root. */
function linkedFrameComponent(source: string, registry: ReadonlyMap<string, string>): string | null {
  const document = sharedDesignParse(source) ?? parse(source);
  const html = document.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === "html");
  const body = html?.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === "body");
  const only = (parent: DefaultTreeAdapterTypes.ParentNode | undefined) => {
    const elements = (parent?.childNodes ?? []).filter((node): node is DefaultTreeAdapterTypes.Element =>
      "tagName" in node && node.tagName !== "style");
    return elements.length === 1 ? elements[0]! : null;
  };
  const root = only(body);
  if (!root?.attrs.some((attribute) => attribute.name === "data-zeros-frame-root")) return null;
  // Duplication places the host in the frame's root, or makes it the root.
  const host = root.tagName.startsWith("zd-") ? root : only(root);
  const name = host?.tagName.startsWith("zd-") ? host.tagName.slice(3) : "";
  return name && registry.has(name) ? name : null;
}

/**
 * Limits a component's style element to its instances: each selector keeps its
 * specificity but matches only the zd-<name> host or what is inside it, and
 * :root or :host means the host. The design runtime reads these two forms back
 * as the authored selector (`authoredComponentSelector`), so keep them in step.
 * An authored @scope keeps its rules as written and has its root limited the
 * same way; one without a root, whose root would be the element holding the
 * style, is rooted at the host.
 */
export function scopeDesignComponentStyle(name: string, css: string, documentContext = false): string {
  const key = `${name}\u0000${documentContext ? 1 : 0}\u0000${css}`;
  const cached = scopedStyles.get(key);
  if (cached !== undefined) return cached;
  const host = `zd-${name}`;
  const scopeSelector = (selector: string) => {
    const complex = selector.trim();
    // A linked frame copy renders as its main's document: page rules apply.
    if (documentContext && /^(?:html|body|:root)$/i.test(complex)) return complex;
    if (/^(?::root|:host)$/i.test(complex)) return `:is(${complex}, ${host}):where(${host})`;
    const tail = PSEUDO_ELEMENT_TAIL.exec(complex);
    const subject = tail ? complex.slice(0, tail.index) : complex;
    // `.field ::placeholder` names the descendants' pseudo-element; a
    // bare combinator at the end of :is() would drop it to .field's own.
    const compound = !subject ? "*" : /[\s>+~]$/.test(subject) ? `${subject}:where(*)` : subject;
    return `:is(${compound}):where(${host}, ${host} *)${tail?.[0] ?? ""}`;
  };
  let scoped = css;
  try {
    const root = postcss.parse(css);
    root.walkAtRules((rule) => {
      if (rule.name.toLowerCase() !== "scope") return;
      for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent)
        if (parent.type === "rule" || (parent.type === "atrule" && (parent as AtRule).name.toLowerCase() === "scope")) return;
      const params = rule.params.trim();
      if (!params.startsWith("(")) {
        rule.params = params ? `(${host}) ${params}` : `(${host})`;
        if (!rule.raws.afterName) rule.raws.afterName = " ";
        return;
      }
      let depth = 0;
      let end = -1;
      for (let index = 0; index < params.length && end < 0; index += 1) {
        const quote = params[index];
        if (quote === '"' || quote === "'") {
          for (index += 1; index < params.length && params[index] !== quote; index += 1) if (params[index] === "\\") index += 1;
        } else if (params[index] === "(") depth += 1;
        else if (params[index] === ")" && --depth === 0) end = index;
      }
      if (end < 0) return;
      const start = postcss.list.comma(params.slice(1, end)).map(scopeSelector).join(", ");
      rule.params = `(${start})${params.slice(end + 1)}`;
    });
    root.walkRules((rule) => {
      let parent = rule.parent;
      while (parent?.type === "atrule") {
        const at = (parent as AtRule).name.toLowerCase();
        if (at.endsWith("keyframes") || at === "scope" || at === "page" || at === "font-feature-values") return;
        parent = parent.parent;
      }
      // A nested rule is relative to its parent, which is already scoped.
      if (parent?.type !== "root") return;
      rule.selectors = rule.selectors.map(scopeSelector);
    });
    scoped = root.toString();
  } catch {
    // CSS PostCSS cannot read is copied as written; the browser drops what it cannot parse either.
  }
  if (scopedStyles.size >= 256) scopedStyles.clear();
  scopedStyles.set(key, scoped);
  return scoped;
}

function injectComponentStyles(
  source: string,
  used: readonly string[],
  definitions: ReadonlyMap<string, ComponentDefinition>,
  budget: ExpansionBudget,
  extra: { rules: readonly string[]; entryFile: string; entryLinks: readonly string[]; documentComponent?: string | null } = { rules: [], entryFile: "", entryLinks: [] },
): string {
  let bytes = Buffer.byteLength(source);
  const styles = new Map<string, string[]>();
  for (const name of used) {
    const scoped: string[] = [];
    const documentContext = extra.documentComponent === name;
    const documentStyles = documentContext ? definitions.get(name)?.template?.documentStyles : undefined;
    const pageStyles = documentStyles
      ? [...(definitions.get(name)?.styles ?? []), ...(["html", "body"] as const).flatMap((tag) =>
        documentStyles[tag] ? [`${tag} { ${documentStyles[tag]!.replace(/[{}<]/g, "")} }`] : [])]
      : definitions.get(name)?.styles ?? [];
    for (const style of pageStyles) {
      budget.charge(style.length);
      const text = scopeDesignComponentStyle(name, style, documentContext);
      bytes += Buffer.byteLength(text) + Buffer.byteLength(name) + 40;
      budget.output(bytes);
      scoped.push(text);
    }
    styles.set(name, scoped);
  }
  // A templated component's own stylesheets come along once each, rebased to
  // the frame, unless the frame already links the same file.
  const linked = new Set(extra.entryLinks.map((href) => resolveFrom(extra.entryFile, href)));
  let linkMarkup = "";
  for (const name of used) {
    const template = definitions.get(name)?.template;
    for (const href of template?.links ?? []) {
      const target = resolveFrom(template!.file, href);
      if (target.startsWith("../") || linked.has(target)) continue;
      linked.add(target);
      const rebased = posix.relative(posix.dirname(extra.entryFile || "x"), target) || posix.basename(target);
      linkMarkup += `<link rel="stylesheet" href="${rebased.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}" data-zeros-component="${name}">`;
    }
  }
  const optionsMarkup = extra.rules.length ? `<style data-zeros-options>${extra.rules.join("\n")}</style>` : "";
  bytes += Buffer.byteLength(linkMarkup) + Buffer.byteLength(optionsMarkup);
  budget.output(bytes);
  const styleMarkup = linkMarkup + used
    .flatMap((name) =>
      (styles.get(name) ?? []).map(
        (style) => `<style data-zeros-component="${name}">${style}</style>`,
      ),
    )
    .join("") + optionsMarkup;
  if (!styleMarkup) return source;
  if (/<\/head\s*>/i.test(source)) {
    return source.replace(/<\/head\s*>/i, `${styleMarkup}</head>`);
  }
  return `${styleMarkup}${source}`;
}

export async function expandDesignComponents(host: ComponentHost,
  workspacePath: string,
  source: string,
  sources?: Readonly<Record<string, string>>,
  entryFile = "",
  options: DesignComponentExpansionOptions = {},
  usage?: DesignComponentExpansionUsage,
): Promise<DesignComponentExpansion> {
  try {
    if (source.length > MAX_EXPANSION_BYTES || Buffer.byteLength(source) > MAX_EXPANSION_BYTES) throw new ComponentBudgetExceeded();
    return await expandBoundedComponents(host, workspacePath, source, sources, entryFile, options, usage);
  } catch (error) {
    if (!(error instanceof ComponentBudgetExceeded)) throw error;
    return { html: Buffer.byteLength(source) <= MAX_EXPANSION_BYTES ? source : "", usedComponents: [], errors: [{ component: "", message: error.message }] };
  }
}

/** A frame that declares options renders its own template; without that and
 * without `<zd-` there is nothing to expand. */
const DECLARES_OPTIONS_PATTERN = /<template\b[^>]*\sdata-zd-options\b/i;
/** Options are declared in <head>, so only the head is searched: a frame
 * without them pays a search that ends near the top of the file. */
const DECLARES_OPTIONS = {
  test: (source: string) => {
    const end = source.search(/<\/head\b|<body\b/i);
    return DECLARES_OPTIONS_PATTERN.test(end < 0 ? source : source.slice(0, end));
  },
};
export const designSourceDeclaresOptions = (source: string) => DECLARES_OPTIONS.test(source);

/** The custom properties a frame's own declaration sets on it, by the same
 * rule as the CSS its render carries. */
export function designFrameOptionPropertyNames(source: string, document: DefaultTreeAdapterTypes.Document): string[] {
  if (!DECLARES_OPTIONS.test(source)) return [];
  let declared: ReturnType<typeof declarationElementsOf>;
  try {
    declared = declarationElementsOf(document);
  } catch (error) {
    if (error instanceof ComponentBudgetExceeded) return [];
    throw error;
  }
  return declared ? componentOptionPropertyNames(readComponentDeclaration(declared.filter((element) => !element.nested)).declaration) : [];
}

/** Each <template data-zd-options> the engine does not read: any outside
 * <head>, or after the first one there. */
export function designIgnoredOptionsTemplates(source: string, document: DefaultTreeAdapterTypes.Document): Array<{ element: DefaultTreeAdapterTypes.Element; inHead: boolean }> {
  if (!/\sdata-zd-options\b/i.test(source)) return [];
  let all: DefaultTreeAdapterTypes.Element[];
  try {
    all = elements(document);
  } catch (error) {
    if (error instanceof ComponentBudgetExceeded) return [];
    throw error;
  }
  const declares = (element: DefaultTreeAdapterTypes.Element) =>
    element.tagName === "template" && element.attrs.some((attribute) => attribute.name === "data-zd-options");
  const head = all.find((element) => element.tagName === "head");
  const read = head?.childNodes.find((child) => "tagName" in child && declares(child));
  return all.filter((element) => element !== read && declares(element)).map((element) => ({ element, inHead: element.parentNode === head }));
}

/** Expanded markup alone, for rendering. Element names come only from start
 * tags, so without `<zd-` (or a declaration of options) there is no instance
 * and expansion is the identity; diagnostics such as the element budget need
 * `expandDesignComponents`. */
export async function expandDesignComponentsHtml(host: ComponentHost,
  workspacePath: string,
  source: string,
  sources?: Readonly<Record<string, string>>,
  entryFile = "",
  options: DesignComponentExpansionOptions = {},
): Promise<string> {
  if (!/<zd-/i.test(source) && Buffer.byteLength(source) <= MAX_EXPANSION_BYTES && !DECLARES_OPTIONS.test(source)) return source;
  return (await expandDesignComponents(host, workspacePath, source, sources, entryFile, options)).html;
}

/** What a frame renders when its component options do not all apply. */
export interface DesignComponentOptionsFallback {
  applied: false;
  /** last-good: this session's last expansion whose options all applied.
   * defaults: no such expansion; failing instances show their defaults.
   * nothing: no such expansion, and the frame's own template failed, so its
   * body is empty. Older renderers are told "defaults" instead. */
  shows: "last-good" | "defaults" | "nothing";
}

/** Expansion for a frame render. A frame whose options do not all apply
 * shows its last good expansion from this session when there is one, and
 * says which it shows; `remember` records a good expansion for next time
 * (a full render does, an identity-only read does not). */
export async function expandDesignComponentsForRender(host: ComponentHost,
  workspacePath: string,
  source: string,
  sources: Readonly<Record<string, string>> | undefined,
  entryFile: string,
  options: DesignComponentExpansionOptions,
  remember: boolean,
): Promise<{ html: string; componentOptions?: DesignComponentOptionsFallback; instances?: DesignFrameInstances }> {
  if (!/<zd-/i.test(source) && Buffer.byteLength(source) <= MAX_EXPANSION_BYTES && !DECLARES_OPTIONS.test(source)) return { html: source };
  const usage: DesignComponentExpansionUsage = { templated: false };
  const expansion = await expandDesignComponents(host, workspacePath, source, sources, entryFile, options, usage);
  if ((!usage.templated && !usage.instances?.hosts.size) || !entryFile) return { html: expansion.html };
  const instancesOf = (shows?: DesignComponentOptionsFallback["shows"]) => {
    if (!usage.instances || usage.instances.hosts.size === 0) return {};
    const record = {
      components: Object.fromEntries(usage.instances.components),
      hosts: Object.fromEntries(usage.instances.hosts),
      ...(shows ? { notApplied: shows } : {}),
    };
    return { instances: { key: createHash("sha256").update(JSON.stringify(record)).digest("hex").slice(0, 16), ...record } };
  };
  if (!expansion.optionsFailed) {
    // A variant is a view of the main, not its last good render.
    if (remember && !options.variant && usage.templated) host.rememberDesignComponentRender(workspacePath, entryFile, expansion.html);
    return { html: expansion.html, ...instancesOf() };
  }
  const lastGood = host.lastGoodDesignComponentRender(workspacePath, entryFile);
  if (lastGood !== undefined) return { html: lastGood, componentOptions: { applied: false, shows: "last-good" }, ...instancesOf("last-good") };
  return { html: expansion.html, componentOptions: { applied: false, shows: expansion.showsNothing?.main ? "nothing" : "defaults" },
    ...instancesOf(expansion.showsNothing?.instances ? "nothing" : "defaults") };
}

export { designComponentSummaryOf, type DesignComponentSummary } from "@zeros/design-web/component-template";

/** The registered frame components: given, or read from the shared canvas. */
async function registryFor(host: ComponentHost, workspacePath: string, options: DesignComponentExpansionOptions): Promise<ReadonlyMap<string, string>> {
  if (options.registry) return options.registry;
  try {
    return await host.registry(workspacePath);
  } catch {
    return new Map();
  }
}

const posix = path.posix;
const resolveFrom = (file: string, href: string) => posix.normalize(posix.join(posix.dirname(file), href.split(/[?#]/)[0]!));

/** One expansion's options work: the template budget shared by every
 * rendering, each instance's generated rule, and whether anything failed. */
interface OptionsWork {
  budget: ComponentTemplateBudget;
  /** Instances marked so far, templated or not; the next one's data-zd-instance. */
  instances: number;
  /** A templated definition rendered. */
  templated?: boolean;
  rules: string[];
  failed: boolean;
  /** The frame's own template failed: it renders an empty body. */
  mainEmpty?: boolean;
  /** An instance the frame places renders nothing: its defaults failed too. */
  instancesEmpty?: boolean;
}

function problemsToErrors(component: string, problems: readonly ComponentOptionProblem[], code: DesignComponentExpansionCode): DesignComponentExpansionError[] {
  return problems.map((problem) => ({ component, code, message: problem.message, ...(problem.severity === "warning" ? { severity: "warning" as const } : {}) }));
}

const templateMessage = (error: unknown) =>
  error instanceof ComponentTemplateError || error instanceof ComponentExpressionError ? error.message : null;

/** Render a templated definition for one instance: its values, else its
 * defaults, else nothing. Returns the markup and the instance's CSS. */
function renderInstance(
  definition: ComponentDefinition & { template: NonNullable<ComponentDefinition["template"]> },
  attributes: ReadonlyMap<string, string>,
  work: OptionsWork,
  errors: DesignComponentExpansionError[],
  oid?: string,
): { body: string; css: string; failed?: true; empty?: true } {
  const { declaration } = definition.template;
  const { values, problems } = componentOptionValues(declaration, attributes);
  errors.push(...problemsToErrors(definition.name, problems, "component-value-invalid").map((error) => (oid ? { ...error, oid } : error)));
  const invalid = problems.some((problem) => problem.severity === "error");
  if (invalid) work.failed = true;
  const attempt = (chosen: ReadonlyMap<string, unknown>) => {
    const holes = work.budget.holes;
    try {
      const scope = componentExpressionScope(declaration, chosen as never, work.budget.expression);
      const body = renderComponentTemplate(definition.body, { scope, ids: "part", budget: work.budget });
      return { body, css: componentOptionCss(declaration, chosen as never, scope) };
    } finally {
      // Holes are bounded per rendering; repeats and steps across the frame.
      work.budget.holes = holes;
    }
  };
  try {
    return { ...attempt(values), ...(invalid ? { failed: true as const } : {}) };
  } catch (error) {
    const message = templateMessage(error);
    if (message === null) throw error;
    work.failed = true;
    errors.push({ component: definition.name, code: "component-expression-invalid", message, file: definition.template.file });
  }
  const defaults = componentInheritedValues(declaration, null);
  try {
    return { ...attempt(defaults), failed: true };
  } catch (error) {
    if (templateMessage(error) === null) throw error;
    return { body: "", css: componentOptionCss(declaration, defaults), failed: true, empty: true };
  }
}

/** The frame's document with nothing in its body: its head's styles,
 * stylesheet links and meta, and the html and body tags. A `<style>` is kept
 * as written, since template holes never apply inside one; a link, meta or
 * html or body tag is kept only when it carries no hole, since a failed
 * template evaluates none. */
function emptyDesignDocument(source: string): string {
  const document = parse(source, { sourceCodeLocationInfo: true });
  const html = document.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === "html");
  const child = (name: string) => html?.childNodes.find((node): node is DefaultTreeAdapterTypes.Element => node.nodeName === name);
  const raw = (location: { startOffset: number; endOffset: number } | undefined) =>
    location ? source.slice(location.startOffset, location.endOffset) : "";
  const tag = (element: DefaultTreeAdapterTypes.Element | undefined, name: string) => {
    const start = raw(element?.sourceCodeLocation?.startTag ?? undefined);
    return start && !start.includes("{{") ? start : `<${name}>`;
  };
  const kept = (child("head")?.childNodes ?? []).flatMap((node) => {
    if (!("tagName" in node) || !["style", "link", "meta"].includes(node.tagName)) return [];
    const text = raw(node.sourceCodeLocation ?? undefined);
    return text && (node.tagName === "style" || !text.includes("{{")) ? [text] : [];
  });
  return `<!doctype html>${tag(html, "html")}<head>${kept.join("")}</head>${tag(child("body"), "body")}</body></html>`;
}

/** The frame's own instances, for the Style panel: each host layer (its
 * data-oid), its component, option attributes and supplied default-slot text. */
function recordInstance(
  usage: DesignComponentExpansionUsage,
  registry: ReadonlyMap<string, string>,
  definition: ComponentDefinition & { template: NonNullable<ComponentDefinition["template"]> },
  instance: DefaultTreeAdapterTypes.Element,
  failed: boolean,
): void {
  const { declaration, file } = definition.template;
  const shape = designComponentBodySlotShape(definition.body);
  const slotted = designInstanceSlottedLayers(instance, shape);
  const text = directDefaultSlotText(instance, shape.fallback);
  recordHost(usage, definition.name, instance, new Set([...declaration.options.map((option) => option.name), COMPONENT_VARIANT_ATTRIBUTE]), () => {
    const summary = definition.template.summary?.() ?? null;
    return { elements: withDesignSlotOptions(summary?.elements ?? [], shape.names, designSlotOptionElement), reach: summary?.reach ?? {},
      file, frame: registry.get(definition.name) === file, ...(summary?.bindings ? { bindings: summary.bindings } : {}) };
  }, { ...(failed ? { failed: true } : {}), ...(text !== undefined ? { text, ...(mixedChildren(instance) ? { mixedText: true as const } : {}) } : {}), ...(slotted ? { slotted } : {}) });
}

/** A plain definition's instance: each attribute slot is a text option with
 * its fallback as the default, and a default slot reports bounded direct
 * text nodes even when elements or comments are interleaved. */
function recordSlotInstance(
  usage: DesignComponentExpansionUsage,
  definition: ComponentDefinition & { slots: NonNullable<ComponentDefinition["slots"]> },
  instance: DefaultTreeAdapterTypes.Element,
): void {
  const { options, content } = definition.slots;
  const text = directDefaultSlotText(instance, content);
  const names = designComponentBodySlotShape(definition.body).names.filter((name) => !options.some((option) => option.name === name));
  const slotted = designInstanceSlottedLayers(instance, { names, fallback: content });
  recordHost(usage, definition.name, instance, new Set(options.map((option) => option.name)), () => ({
    elements: [...options.map((option) => ({ tag: "zd-option", attributes: [{ name: "name", value: option.name }, { name: "type", value: "text" },
      { name: "default", value: option.fallback }] })), ...names.map(designSlotOptionElement)],
    reach: {},
    file: `components/${definition.name}.html`,
    frame: false,
  }), { ...(text !== undefined ? { text, ...(mixedChildren(instance) ? { mixedText: true as const } : {}) } : {}), ...(slotted ? { slotted } : {}) });
}

/** Whether a host's direct text sits beside other children: only a renderer
 * that writes through the virtual default slot can edit it there. */
function mixedChildren(instance: DefaultTreeAdapterTypes.Element): boolean {
  return !instance.childNodes.every((child) => child.nodeName === "#text");
}

function directDefaultSlotText(
  instance: DefaultTreeAdapterTypes.Element,
  hasDefaultSlot: boolean,
): string | undefined {
  if (!hasDefaultSlot) return undefined;
  const text = instance.childNodes
    .filter((child) => child.nodeName === "#text")
    .map((child) => (child as DefaultTreeAdapterTypes.TextNode).value)
    .join("");
  return text.length <= DESIGN_COMPONENT_RECORD_LIMITS.attributeValue ? text : undefined;
}

function recordHost(
  usage: DesignComponentExpansionUsage,
  name: string,
  instance: DefaultTreeAdapterTypes.Element,
  names: ReadonlySet<string>,
  component: () => DesignFrameInstances["components"][string],
  extra: { failed?: true; text?: string; mixedText?: true; slotted?: Record<string, string[]> },
): void {
  if (instance.attrs.some((attribute) => attribute.name === "data-zd-part")) return;
  const oid = instance.attrs.find((attribute) => attribute.name === "data-oid")?.value;
  if (!oid || oid.length > DESIGN_COMPONENT_RECORD_LIMITS.layerId || INHERITED_NAMES.has(oid) || INHERITED_NAMES.has(name)) return;
  const record = usage.instances ??= { components: new Map(), hosts: new Map() };
  if (record.hosts.size >= DESIGN_FRAME_INSTANCE_LIMITS.hosts) return;
  if (!record.components.has(name)) {
    if (record.components.size >= DESIGN_FRAME_INSTANCE_LIMITS.components) return;
    record.components.set(name, designComponentRecordWithinLimits(component(), designFrameInstanceComponentSchema));
  }
  const attributes = new Map<string, string>();
  const ignored = new Map<string, string>();
  const overrides = new Map<string, string>();
  for (const attribute of instance.attrs) {
    if (attribute.name.startsWith(DESIGN_PART_STYLE_ATTRIBUTE_PREFIX)) {
      const part = attribute.name.slice(DESIGN_PART_STYLE_ATTRIBUTE_PREFIX.length);
      if (part && attribute.name.length <= DESIGN_COMPONENT_RECORD_LIMITS.attributeName && overrides.size < DESIGN_COMPONENT_RECORD_LIMITS.attributes) {
        // An override too long to report would mislead, as an option's would.
        if (attribute.value.length > DESIGN_COMPONENT_RECORD_LIMITS.attributeValue) return;
        if (attribute.value.trim()) overrides.set(part, attribute.value.trim());
      }
      continue;
    }
    if (!names.has(attribute.name)) {
      if (componentIgnoresAttribute(attribute.name) && attribute.name.length <= DESIGN_COMPONENT_RECORD_LIMITS.attributeName &&
        attribute.value.length <= DESIGN_COMPONENT_RECORD_LIMITS.attributeValue && ignored.size < DESIGN_COMPONENT_RECORD_LIMITS.attributes)
        ignored.set(attribute.name, attribute.value);
      continue;
    }
    // A value too long to report would mislead; the host shows no Options.
    if (attribute.value.length > DESIGN_COMPONENT_RECORD_LIMITS.attributeValue) return;
    attributes.set(attribute.name, attribute.value);
  }
  record.hosts.set(oid, { component: name, attributes: Object.fromEntries(attributes), ...(extra.failed ? { failed: true as const } : {}),
    ...(ignored.size ? { ignored: Object.fromEntries(ignored) } : {}), ...(overrides.size ? { overrides: Object.fromEntries(overrides) } : {}),
    ...(extra.text !== undefined ? { text: extra.text } : {}), ...(extra.mixedText ? { mixedText: true as const } : {}), ...(extra.slotted ? { slotted: extra.slotted } : {}) });
}

/** A top-level instance of a name no definition answers to, so the panel and
 * canvas can say which component is gone instead of showing an empty layer. */
function recordMissingInstance(usage: DesignComponentExpansionUsage, name: string, instance: DefaultTreeAdapterTypes.Element): void {
  if (instance.attrs.some((attribute) => attribute.name === "data-zd-part")) return;
  const oid = instance.attrs.find((attribute) => attribute.name === "data-oid")?.value;
  if (!oid || oid.length > DESIGN_COMPONENT_RECORD_LIMITS.layerId || INHERITED_NAMES.has(oid) || !/^[a-z][a-z0-9-]{0,63}$/.test(name)) return;
  const record = usage.instances ??= { components: new Map(), hosts: new Map() };
  if (record.hosts.size >= DESIGN_FRAME_INSTANCE_LIMITS.hosts) return;
  record.hosts.set(oid, { component: name, attributes: {}, missing: true });
}

async function expandBoundedComponents(host: ComponentHost,
  workspacePath: string, source: string, sources: Readonly<Record<string, string>> | undefined, entryFile: string,
  options: DesignComponentExpansionOptions, usage?: DesignComponentExpansionUsage,
): Promise<DesignComponentExpansion> {
  const budget = new ExpansionBudget();
  const registry = /<zd-/i.test(source) ? await registryFor(host, workspacePath, options) : new Map<string, string>();
  const loaded = await loadDefinitions(host, workspacePath, source, sources, registry);
  const definitions = loaded.definitions;
  // Existing definitions use Design-root URL origins. Rebase only definition
  // markup/styles; frame-authored slot children keep the entry file's origin.
  // A registered frame's references are relative to its own file.
  for (const definition of definitions.values()) {
    const from = definition.template && registry.get(definition.name) === definition.template.file ? definition.template.file : "";
    if (from ? posix.dirname(from) === posix.dirname(entryFile || from) : !entryFile.includes("/")) continue;
    try {
      definition.body = rebaseDesignHtmlReferences(definition.body, from, entryFile);
      definition.styles = definition.styles.map((style) => rebaseDesignCssReferences(style, from, entryFile));
    } catch {
      loaded.errors.push({ component: definition.name, message: "Component URLs could not be prepared; repair its authored HTML/CSS." });
    }
  }
  const used = new Set<string>();
  const errors: DesignComponentExpansionError[] = [];
  const work: OptionsWork = { budget: createComponentTemplateBudget(), instances: 0, rules: [], failed: false };

  // A main component frame renders its own template first, with its defaults
  // or the variant it shows; its instances then expand inside the result.
  let entry = source;
  // Every shared tree is located, as parseDesignSource builds it.
  const entryDeclared = DECLARES_OPTIONS.test(source)
    ? declarationElementsOf(sharedDesignParse(source) ?? parse(source, { sourceCodeLocationInfo: true })) : null;
  if (entryDeclared) {
    const entryName = [...registry].find(([, file]) => file === entryFile)?.[0] ?? "";
    const declaration = readDeclaration(entryDeclared, entryName, entryFile, errors, source);
    const values = componentInheritedValues(declaration, options.variant ?? null);
    try {
      const scope = componentExpressionScope(declaration, values, work.budget.expression);
      entry = renderComponentTemplate(source, { scope, ids: "copy", budget: work.budget, document: true });
      const shownState = componentStateVariantOf(declaration, options.variant)?.state;
      if (shownState) entry = showDesignComponentState(entry, shownState);
      const css = componentOptionCss(declaration, values, scope);
      if (css) work.rules.push(`:root { ${css} }`);
    } catch (error) {
      const message = templateMessage(error);
      if (message === null) throw error;
      work.failed = true;
      work.mainEmpty = true;
      errors.push({ component: entryName, code: "component-expression-invalid", message, file: entryFile,
        ...(error instanceof ComponentTemplateError && error.offset !== undefined ? { offset: error.offset, line: lineOf(source, error.offset) } : {}) });
      // Raw holes would show as text; render nothing, as an instance does.
      entry = emptyDesignDocument(source);
    }
    budget.charge(entry.length);
    budget.output(Buffer.byteLength(entry));
  }

  const expand = (
    markup: string,
    stack: readonly string[],
    depth: number,
  ): string => {
    if (depth > MAX_EXPANSION_DEPTH) return markup;
    budget.charge(markup.length);
    const fragment = parseFragment(markup, { sourceCodeLocationInfo: true });
    const instances = elements(fragment).filter(
      (element) =>
        element.tagName.startsWith("zd-") &&
        element.sourceCodeLocation &&
        !hasComponentAncestor(element),
    );
    let result = markup;
    for (const instance of instances.sort(
      (left, right) =>
        (right.sourceCodeLocation?.startOffset ?? 0) -
        (left.sourceCodeLocation?.startOffset ?? 0),
    )) {
      if (++budget.instances > MAX_EXPANSION_INSTANCES) throw new ComponentBudgetExceeded();
      const name = instance.tagName.slice(3);
      const definition = definitions.get(name);
      if (!definition) {
        if (usage && !loaded.unavailable.has(name)) recordMissingInstance(usage, name, instance);
        continue;
      }
      if (stack.includes(name) || depth === MAX_EXPANSION_DEPTH) {
        if (errors.length < MAX_COMPONENT_DIAGNOSTICS) errors.push({
          component: name,
          message: `Component cycle or depth limit reached for zd-${name}.`,
        });
        continue;
      }
      used.add(name);
      const location = instance.sourceCodeLocation!;
      const tagStart = location.startTag?.startOffset ?? location.startOffset;
      let startTag = location.startTag ? result.slice(location.startTag.startOffset, location.startTag.endOffset) : result.slice(location.startOffset, location.endOffset);
      let filled: string;
      const id = String(++work.instances);
      const definitionOwned = instance.attrs.some((attribute) => attribute.name === "data-zd-part");
      const overrides = designPartStyleOverrides(instance.attrs);
      const overridden = (body: string) => {
        if (!overrides.size) return body;
        budget.charge(body.length);
        return applyDesignPartStyleOverrides(body, overrides, !definitionOwned);
      };
      if (definition.template) {
        const attributes = new Map(instance.attrs.map((attribute) => [attribute.name, attribute.value]));
        const templated = definition as ComponentDefinition & { template: NonNullable<ComponentDefinition["template"]> };
        // Definition OIDs remain physical CSS identities, not authored hosts.
        const oid = attributes.has("data-zd-part") ? undefined : attributes.get("data-oid");
        const rendered = renderInstance(templated, attributes, work, errors, oid);
        if (usage) recordInstance(usage, registry, templated, instance, rendered.failed === true);
        if (depth === 0 && rendered.empty) work.instancesEmpty = true;
        work.templated = true;
        if (rendered.css) work.rules.push(`:where([data-zd-instance="${id}"]) { ${rendered.css} }`);
        filled = rendered.body ? fillSlots(overridden(rendered.body), markup, instance, budget) : "";
      } else {
        if (usage && definition.slots)
          recordSlotInstance(usage, definition as ComponentDefinition & { slots: NonNullable<ComponentDefinition["slots"]> }, instance);
        filled = fillSlots(overridden(definition.body), markup, instance, budget);
      }
      const hostStyle = instance.attrs.find((attribute) => attribute.name === "style")?.value;
      budget.charge(filled.length);
      // A plain components/ file expands exactly as it always has: its host
      // keeps its box.
      const boxed = filled && definition.template ? designInstanceRootBody(filled, { style: hostStyle, className: instance.attrs.find((attribute) => attribute.name === "class")?.value,
        ...(definitionOwned ? { ownStyle: instance.attrs.find((attribute) => attribute.name === "data-zd-own-style")?.value ?? "",
          sourceStyle: instance.attrs.find((attribute) => attribute.name === "data-zd-source-style")?.value ?? hostStyle } : {}) }) : null;
      if (boxed !== null) {
        filled = boxed;
        // The root is the instance's box; the host keeps no style or class.
        const spans = (["style", "class"] as const).flatMap((name) => location.attrs?.[name] ? [location.attrs[name]!] : [])
          .sort((left, right) => right.startOffset - left.startOffset);
        for (const span of spans) {
          let start = span.startOffset - tagStart;
          while (start > 0 && /\s/.test(startTag[start - 1]!)) start -= 1;
          startTag = `${startTag.slice(0, start)}${startTag.slice(span.endOffset - tagStart)}`;
        }
        const oid = instance.attrs.find((attribute) => attribute.name === "data-oid")?.value;
        const record = oid ? usage?.instances?.hosts.get(oid) : undefined;
        if (record && hostStyle?.trim() && hostStyle.length <= DESIGN_COMPONENT_RECORD_LIMITS.attributeValue) record.style = hostStyle.trim();
      }
      startTag = startTag.replace(/\s*\/?>$/, (end) => `${boxed !== null ? ' style="display: contents"' : ""} data-zd-instance="${id}"${end.trim() === "/>" ? " />" : ">"}`);
      const expanded = expand(filled, [...stack, name], depth + 1);
      budget.charge(result.length + expanded.length);
      // Charge construction before allocating; the exact output is checked below.
      budget.output(Buffer.byteLength(result) + Buffer.byteLength(expanded));
      if (location.startTag && location.endTag) {
        result = `${result.slice(0, location.startTag.startOffset)}${startTag}${expanded}${result.slice(location.endTag.startOffset)}`;
      } else {
        // A plain definition's unclosed instance keeps the shape it always had,
        // marked as an instance like any other.
        if (!definition.template)
          startTag = location.startTag ? `${startTag}${result.slice(location.startTag.endOffset, location.endOffset)}` : result.slice(location.startOffset, location.endOffset);
        startTag = startTag.replace(/\/\s*>$/, ">");
        result = `${result.slice(0, location.startOffset)}${startTag}${expanded}</${instance.tagName}>${result.slice(location.endOffset)}`;
      }
      if (Buffer.byteLength(result, "utf8") > MAX_EXPANSION_BYTES) {
        throw new ComponentBudgetExceeded();
      }
    }
    return result;
  };

  const expandedEntry = expand(entry, [], 0);
  if (usage) usage.templated = entryDeclared !== null || work.templated === true;
  const usedNames = [...used].sort();
  const carriesLinks = usedNames.some((name) => definitions.get(name)?.template?.links.length);
  const documentComponent = entryDeclared ? null : linkedFrameComponent(source, registry);
  const bodyClass = documentComponent ? definitions.get(documentComponent)?.template?.documentStyles?.bodyClass : undefined;
  const injected = injectComponentStyles(
    expandedEntry,
    usedNames,
    definitions,
    budget,
    { rules: work.rules, entryFile, entryLinks: carriesLinks ? stylesheetLinksOf(parse(expandedEntry)) : [],
      documentComponent },
  );
  const html = bodyClass ? withBodyClass(injected, bodyClass) : injected;
  return {
    html,
    usedComponents: [...used].sort(),
    // loadDefinitions visits only the frame's bounded transitive dependency
    // graph. Keep nested diagnostics even when an ancestor is also invalid:
    // invalid definitions remain previewable and their safe remainder expands.
    errors: [...loaded.errors, ...errors].slice(0, MAX_COMPONENT_DIAGNOSTICS),
    ...(work.failed ? { optionsFailed: true as const } : {}),
    ...(work.mainEmpty || work.instancesEmpty ? { showsNothing: { main: work.mainEmpty === true, instances: work.instancesEmpty === true } } : {}),
    ...(loaded.unavailable.size ? { unavailable: [...loaded.unavailable] } : {}),
    ...(loaded.missing.size ? { missing: loaded.missing } : {}),
  };
}
