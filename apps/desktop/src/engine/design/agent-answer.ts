import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { DESIGN_TOOL_LIMITS, formatDesignAddress, type designChangeAnswerSchema } from "@zeros/design-runtime/agent-tools";
import { rebaseDesignHtmlReferences } from "@zeros/design-web";
import type { z } from "zod";
import { designCheckAnswer, designFrameFindings, DRAWN_CHECKS, drawDesignPage, groups, type DesignAgentFinding } from "./agent-check";
import { composeDesignAgentFrame, inDesignAgentFolder } from "./agent-frame";
import { formatDesignAgentPlace, type DesignAgentChange } from "./agent-save";
import { DesignBrowserBusyError } from "./capture-client";
import { lintDesignFrames } from "./document";
import type { DesignFrameRestorePoint } from "./document-model";
import { rewriteFrameTitleSource } from "./frame-lifecycle";

type Answer = z.infer<typeof designChangeAnswerSchema>;
type Unfinished = NonNullable<Answer["unfinished"]>[number];

/** What an answer shows of a change: its pictures, and what it made wrong. */
export interface DesignAgentView {
  answer: Pick<Answer, "findings" | "more" | "pictures" | "unfinished">;
  /** As base64, one for each of `pictures`. */
  pngs: string[];
}

/** How long one answer goes on to the next frame. */
const DRAWING_MS = 4_000;

interface Shown {
  file: string;
  now: DesignFrameRestorePoint;
  /** As it was before, in the file it has now. */
  was?: DesignFrameRestorePoint;
}

/** Shows what a change that landed did. Whatever fails here, it stays landed. */
export async function showDesignAgentChange(change: DesignAgentChange, withPictures: boolean, signal?: AbortSignal): Promise<DesignAgentView> {
  try {
    return await view(change, withPictures, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { answer: { findings: [], more: 0, pictures: [], unfinished: [{ target: change.folder.address, part: "check", code: "unavailable", message }] }, pngs: [] };
  }
}

async function view({ folder, frames, touched }: DesignAgentChange, withPictures: boolean, signal?: AbortSignal): Promise<DesignAgentView> {
  const withLayers = new Set(touched.flatMap(({ file, layer }) => (layer === undefined ? [] : [file])));
  const shown = frames.flatMap(({ before, after }): Shown[] => {
    if (!after) return [];
    if (!before) return [{ file: after.file, now: after }];
    const was = before.file === after.file ? before : { ...before, source: rebaseDesignHtmlReferences(before.source, before.file, after.file, { strict: true }) };
    return withLayers.has(after.file) || looksOther(was, after) ? [{ file: after.file, now: after, was }] : [];
  });
  if (!shown.length) return { answer: { findings: [], more: 0, pictures: [] }, pngs: [] };
  const here = new Set(touched.map(place => formatDesignAgentPlace(folder, place)));
  const findings: DesignAgentFinding[] = [], pictures: Answer["pictures"] = [], pngs: string[] = [];
  const unfinished: (Omit<Unfinished, "target"> & { file: string })[] = [];
  await inDesignAgentFolder(folder, async ({ canvas, context }) => {
    const lint = async (texts: (readonly [string, string])[]) =>
      groups((await lintDesignFrames(folder.checkout.root, texts.map(([file]) => file), context, signal, new Map(texts))).violations, ({ file }) => file);
    const draw = async (file: string, { source, geometry: { w: width, h: height } }: DesignFrameRestorePoint, picture?: { maxSize: number }) => {
      const { theme, page } = await composeDesignAgentFrame(folder, file, source, canvas, { width, height });
      const drawn = await drawDesignPage(page, picture, signal);
      return drawn && { ...drawn, theme };
    };
    const written = await lint(shown.map(({ file, now }) => [file, now.source]));
    const writtenBefore = await lint(shown.flatMap(({ file, was }) => (was && written.has(file) ? [[file, was.source] as const] : [])));
    const until = Date.now() + DRAWING_MS;
    /** Why no other frame is drawn either. */
    let why: Pick<Unfinished, "code" | "message"> | undefined;
    for (const [index, { file, now, was }] of shown.entries()) {
      const address = `${folder.address}${file}`;
      const picture = withPictures && index < DESIGN_TOOL_LIMITS.pictures ? { maxSize: DESIGN_TOOL_LIMITS.pictureSize } : undefined;
      if (index && Date.now() > until) why ??= { code: "busy", message: "There are too many for one answer." };
      let failed = why;
      const drawn = why ? null : await draw(file, now, picture).catch(error => {
        failed = { code: "unavailable", message: "The browser could not draw it." };
        if (signal?.aborted || error instanceof DesignBrowserBusyError) failed = why = { code: "busy", message: "The browser is busy." };
        return null;
      });
      if (!drawn) {
        failed ??= why = { code: "unavailable", message: "This computer has no browser." };
        unfinished.push(...(picture ? [{ file, part: "picture" as const, ...failed }] : []), { file, part: "check", ...failed });
      } else if (drawn.picture) {
        const { data, scale, ...size } = drawn.picture;
        pictures.push({ target: address, theme: drawn.theme, ...size, scale: Number(scale.toPrecision(4)) });
        pngs.push(data);
      }
      const audit = drawn?.audit ?? [];
      const found = designFrameFindings(address, now.source, written.get(file) ?? [], audit);
      if (!was || found.every(({ target }) => here.has(target))) {
        findings.push(...found);
        continue;
      }
      const auditBefore = audit.length ? await draw(file, was).then(drawn => drawn?.audit ?? [], () => []) : [];
      findings.push(...madeWrong(found, designFrameFindings(address, was.source, writtenBefore.get(file) ?? [], auditBefore),
        here, new Set(designFrameLayers(was.source).map(({ key: id }) => formatDesignAddress({ path: address, id })))));
    }
  });
  const { findings: listed, more } = designCheckAnswer(findings);
  return { answer: { findings: listed, more, pictures, ...(unfinished.length ? { unfinished: together(folder.address, unfinished) } : {}) }, pngs };
}

/** Whether people see a difference in a frame of which no layer changed. A
 * title is on the canvas, and in the page nobody sees it. */
function looksOther(was: DesignFrameRestorePoint, now: DesignFrameRestorePoint): boolean {
  if (was.geometry.w !== now.geometry.w || was.geometry.h !== now.geometry.h) return true;
  if (was.source === now.source) return false;
  const [one, other] = [was, now].map(({ source }) => rewriteFrameTitleSource(source, ""));
  return one !== other;
}

/** The problems that came with a change, and those that are left in what it
 * touched. An older one elsewhere would send the agent to work nobody asked for. */
function madeWrong(found: readonly DesignAgentFinding[], before: readonly DesignAgentFinding[], touched: ReadonlySet<string>, layersBefore: ReadonlySet<string>): DesignAgentFinding[] {
  const kind = ({ rule, level, message }: DesignAgentFinding) => JSON.stringify([rule, level, message]);
  const known = groups(before, kind);
  return [...groups(found, kind)].flatMap(([name, same]) => {
    const old = known.get(name) ?? [], targets = new Set(old.map(({ target }) => target));
    // A layer without an id of its own can have another address now, with the same old problem.
    return same.filter(({ target }) => touched.has(target) || (!targets.has(target) && (layersBefore.has(target) || same.length > old.length)));
  });
}

/** One entry for all frames with the same trouble. */
function together(folder: string, unfinished: readonly (Omit<Unfinished, "target"> & { file: string })[]): Unfinished[] {
  return [...groups(unfinished, ({ part, message }) => `${part} ${message}`).values()].map(same => {
    const { file, part, code, message } = same[0]!;
    const what = part === "check" ? `${DRAWN_CHECKS} are not checked` : "There is no picture";
    return { target: same.length > 1 ? folder : `${folder}${file}`, part, code, message: `${what}${same.length > 1 ? ` in ${same.length} frames` : ""}. ${message}` };
  });
}
