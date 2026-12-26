import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { designFrameLayers, type DesignFrameLayer } from "@zeros/design-runtime/agent-look";
import type { DesignMeasurement } from "@zeros/design-runtime/agent-measure";
import { DESIGN_TOOL_LIMITS, formatDesignAddress, type designCheckAnswerSchema, type designFindingSchema, type DesignToolInput } from "@zeros/design-runtime/agent-tools";
import type { z } from "zod";
import { composeDesignAgentFrame, designAgentPages, inDesignAgentFolder, readDesignAgentFrame, type DesignAgentFolderContent } from "./agent-frame";
import { designAgentFolders, DesignAgentToolError, designAgentTarget, readDesignAgentAddress, type DesignAgentFolder, type DesignAgentPlace } from "./agent-target";
import { designCanvasItemViolations } from "./canvas-items";
import { DesignBrowserBusyError, measureDesignFrame } from "./capture-client";
import { designUnknownThemeMessage, lintDesignFrames, readDesignThemeNames } from "./document";
import type { CanvasDocument, DesignLintViolation } from "./document-model";
import { isFrameFile, readBoundedDesignFrameSource } from "./document-storage";

type Check = DesignToolInput<"design_check">;
type Finding = z.infer<typeof designFindingSchema>;
export type { Finding as DesignAgentFinding };
type Audit = NonNullable<DesignMeasurement["audit"]>;

/** How long one check draws frames. Sources alone are checked however many there are. */
const DRAWING_MS = 8_000;
/** What only a drawn frame shows. */
export const DRAWN_CHECKS = "Contrast, overflow and spacing";
/** Rules that wait behind the others: how it looks first, how it is written next, a matter of taste last. */
const LATER = ["contrast", "overflow", "component-class", "frame-class", "literal-token-value", "repeated-inline-style", "repeated-markup", "spacing-scale"];
/** Zeros gives every layer its id by itself. */
const OWN_WORK = new Set(["oid-missing", "oid-duplicate"]);

/** The browser's part of one check, over all of its folders. */
interface Drawing {
  /** The time that is left. */
  ms: number;
  frames: number;
  /** Frames that were not drawn, and why. */
  left: number;
  why: string;
}

/** What `design_check` answers. It writes nothing. */
export async function checkDesign({ target: asked, theme }: Check, place: DesignAgentPlace, signal?: AbortSignal): Promise<z.infer<typeof designCheckAnswerSchema>> {
  const folders = await designAgentFolders(place);
  if (!folders.length) throw new DesignAgentToolError("no_design_folder");
  const address = asked === undefined ? undefined : readDesignAgentAddress(asked, place);
  const target = address && designAgentTarget(address, folders);
  if (target?.id !== undefined && (!target.file || target.file.endsWith("/")))
    throw new DesignAgentToolError("invalid", formatDesignAddress(address!), "Check a folder, a page, a frame or a layer.");
  const findings: Finding[] = [];
  const drawing: Drawing = { ms: DRAWING_MS, frames: 0, left: 0, why: "" };
  for (const folder of target ? [target] : folders) {
    try {
      findings.push(...await inDesignAgentFolder(folder, content => folderFindings(folder, content, address?.path ?? folder.address, target?.id, theme, drawing, signal)));
    } catch (error) {
      if (signal?.aborted || (error instanceof DesignAgentToolError && error.code !== "unavailable")) throw error;
      // A folder that cannot be read is what is wrong, and must not hide the others.
      findings.push({ target: folder.address, rule: "design-unreadable", level: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }
  const { frames, left, why } = drawing;
  return designCheckAnswer(findings, left ? `${DRAWN_CHECKS} are not checked in ${left} of ${frames} ${frames === 1 ? "frame" : "frames"}: ${why}` : undefined);
}

async function folderFindings(folder: DesignAgentFolder, content: DesignAgentFolderContent, address: string, layer: string | undefined, theme: string | undefined,
  drawing: Drawing, signal?: AbortSignal): Promise<Finding[]> {
  const { root } = folder.checkout;
  const { canvas, context } = content;
  if (theme !== undefined) {
    const themes = await readDesignThemeNames(root);
    if (!themes.includes(theme)) throw new DesignAgentToolError("invalid", folder.address, designUnknownThemeMessage(theme, themes));
  }
  const findings: Finding[] = [];
  const frame = isFrameFile(address.slice(folder.address.length)) ? address.slice(folder.address.length) : undefined;
  const pages = frame === undefined ? designAgentPages(folder, content, address) : [];
  if (frame === undefined) {
    const items = await designCanvasItemViolations(root, canvas, context.layout, address === folder.address ? undefined : pages[0]!.id);
    findings.push(...items.map(({ file, ruleId, severity, message, fix }) => ({ target: `${folder.address}${file}`, rule: ruleId, level: severity, message, fix })));
  }
  const files: string[] = [];
  for (const file of frame === undefined ? pages.flatMap(page => page.frameFiles) : [frame]) {
    if (await readBoundedDesignFrameSource(root, file).then(() => true, () => false)) files.push(file);
    else if (frame !== undefined) throw new DesignAgentToolError("not_found", address);
    else findings.push({ target: `${folder.address}${file}`, rule: "frame-missing", level: "error", message: "The canvas has this frame, but its file is missing or cannot be read." });
  }
  const written = groups((await lintDesignFrames(root, files, context, signal)).violations, ({ file }) => file);
  const drawn = await drawnAudits(folder, files, canvas, theme, drawing, signal);
  for (const file of files) {
    signal?.throwIfAborted();
    const inFile = written.get(file) ?? [], inPicture = drawn.get(file) ?? [];
    if (layer === undefined && !inFile.length && !inPicture.length) continue;
    const source = await readDesignAgentFrame(folder, file);
    const inFrame = designFrameFindings(`${folder.address}${file}`, source, inFile, inPicture, layer);
    if (inFrame.length) folder.memory?.saw(folder, file, source);
    findings.push(...inFrame);
  }
  return findings;
}

async function drawnAudits(folder: DesignAgentFolder, files: readonly string[], canvas: CanvasDocument, theme: string | undefined,
  drawing: Drawing, signal?: AbortSignal): Promise<Map<string, Audit>> {
  const drawn = new Map<string, Audit>();
  drawing.frames += files.length;
  const until = Date.now() + drawing.ms;
  // With more frames than there is time for, the latest changes count most.
  const changed = new Map(await Promise.all(files.map(async file =>
    [file, (await stat(path.join(folder.checkout.root, folder.directory, file)).catch(() => null))?.mtimeMs ?? 0] as const)));
  for (const [index, file] of [...files].sort((a, b) => changed.get(b)! - changed.get(a)!).entries()) {
    const rest = files.length - index;
    if (Date.now() >= until) {
      drawing.left += rest;
      drawing.why ||= "there are too many for one check. Ask for a page or a frame.";
      break;
    }
    try {
      const { page } = await composeDesignAgentFrame(folder, file, await readDesignAgentFrame(folder, file), canvas, { theme });
      const drawnPage = await drawDesignPage(page, undefined, signal);
      if (drawnPage) { drawn.set(file, drawnPage.audit); continue; }
      drawing.why ||= "this computer has no browser.";
    } catch (error) {
      if (signal?.aborted) throw error;
      drawing.why ||= error instanceof Error ? error.message : String(error);
      if (!(error instanceof DesignBrowserBusyError)) { drawing.left++; continue; }
    }
    drawing.left += rest;
    break;
  }
  drawing.ms = Math.max(0, until - Date.now());
  return drawn;
}

/** Audits of pages that were drawn before. A page that is the same in every
 * byte has the same ones, so a second check draws only what changed. */
const audits = new Map<string, Audit>();
const KEPT_AUDITS = 1_000;

/** Null when this computer has no browser. */
export async function drawDesignPage(page: { revision: string; html: string; width: number; height: number }, picture?: { maxSize: number }, signal?: AbortSignal): Promise<{ audit: Audit; picture?: DesignMeasurement["picture"] } | null> {
  const key = createHash("sha256").update(`${page.width}x${page.height}\n${page.html}`).digest("base64");
  const known = audits.get(key);
  const drawn = known && !picture ? undefined : await measureDesignFrame({ ...page, ...(picture ? { picture } : {}), ...(known ? {} : { audit: true }) }, signal);
  if (drawn === null) return null;
  const audit = known ?? drawn?.audit ?? [];
  audits.delete(key);
  audits.set(key, audit);
  if (audits.size > KEPT_AUDITS) audits.delete(audits.keys().next().value!);
  return { audit, picture: drawn?.picture };
}

/** One frame's problems by the address of the layer they are in, or only those
 * in and below `layer`. */
export function designFrameFindings(address: string, source: string, written: readonly DesignLintViolation[], drawn: Audit, layer?: string): Finding[] {
  const layers = designFrameLayers(source);
  const start = layer === undefined ? 0 : layers.findIndex(({ key }) => key === layer);
  if (start < 0) throw new DesignAgentToolError("not_found", `${address}#${layer}`);
  const within = (index: number) => layer === undefined || (index >= start && index < layers[start]!.end);
  const at = (index: number) => (index < 0 ? address : `${address}#${layers[index]!.key}`);
  const places = new Map(layers.map(({ renderId }, index) => [renderId, index]));
  const findings: Finding[] = [];
  for (const { ruleId, severity, message, fix, line, column, oid } of written) {
    if (OWN_WORK.has(ruleId)) continue;
    const index = writtenIn(layers, line, column, oid);
    if (within(index)) findings.push({ target: at(index), rule: ruleId, level: severity, message, ...(fix ? { fix } : {}), line });
  }
  for (const { ruleId, oid, message, fix } of drawn) {
    // What a placed component draws inside itself is checked in its own file.
    const index = places.get(oid);
    if (index !== undefined && within(index)) findings.push({ target: at(index), rule: ruleId, level: "warning", message, fix, line: layers[index]!.element.sourceCodeLocation!.startTag!.startLine });
  }
  return findings;
}

/** The innermost layer around a place in the file, or the layer a finding names. */
function writtenIn(layers: readonly DesignFrameLayer[], line: number, column: number, id: string | undefined): number {
  const isBefore = (aLine: number, aColumn: number, bLine: number, bColumn: number) => aLine < bLine || (aLine === bLine && aColumn <= bColumn);
  const named = (layer: DesignFrameLayer) => id === undefined || layer.element.attrs.some(({ name, value }) => name === "data-oid" && value === id);
  const around = layers.map(({ element: { sourceCodeLocation: place } }) =>
    isBefore(place!.startLine, place!.startCol, line, column) && isBefore(line, column + 1, place!.endLine, place!.endCol)).lastIndexOf(true);
  return around >= 0 && named(layers[around]!) ? around : id === undefined ? -1 : layers.findIndex(named);
}

/** Worst first. The same problem in many layers is one finding that names a
 * few of them, and a rule's advice is given once. */
export function designCheckAnswer(findings: readonly Finding[], note?: string): z.infer<typeof designCheckAnswerSchema> {
  const order = ({ level, rule }: Finding) => (level === "error" ? -1 : LATER.indexOf(rule) + 1);
  const same = [...groups([...findings].sort((a, b) => order(a) - order(b)), ({ rule, level, message, fix }) => JSON.stringify([rule, level, message, fix])).values()];
  const errors = same.filter(([first]) => first!.level === "error").length;
  const listed: Finding[] = [];
  const advised = new Set<string>();
  let bytes = 0;
  for (const [first, ...others] of same.slice(0, DESIGN_TOOL_LIMITS.findings)) {
    const { fix, ...finding } = first!;
    const file = finding.target.split("#")[0]!;
    const more = [...new Set(others.map(({ target }) => target))].filter(target => target !== finding.target)
      .map(target => (target.startsWith(`${file}#`) ? target.slice(file.length) : target));
    if (more.length) finding.message += ` Also in ${more.slice(0, 3).join(", ")}${more.length > 3 ? ` and ${more.length - 3} more` : ""}.`;
    // Each error needs its own repair. A warning's advice only changes the name in it.
    const advice = finding.level === "error" ? `${finding.rule} ${fix}` : finding.rule;
    const row = { ...finding, ...(fix && !advised.has(advice) ? { fix } : {}) };
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (listed.length && bytes > DESIGN_TOOL_LIMITS.lookBytes) break;
    advised.add(advice);
    listed.push(row);
  }
  return { errors, warnings: same.length - errors, findings: listed, more: same.length - listed.length, ...(note ? { note } : {}) };
}

export function groups<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const found = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item), group = found.get(name);
    if (group) group.push(item);
    else found.set(name, [item]);
  }
  return found;
}
