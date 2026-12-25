import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { DesignFrameDraft, DesignPlace } from "@zeros/design-runtime/agent-change";
import type { DesignToolInput } from "@zeros/design-runtime/agent-tools";
import { assertSafeDesignHtmlDocument, rebaseDesignHtmlReferences } from "@zeros/design-web";
import { DESIGN_MAX_PAGES } from "@zeros/protocol/design-pages";
import { designPageFolderProblem, portableDesignName } from "@zeros/protocol/design-path";
import { parse } from "parse5";
import postcss from "postcss";
import { DesignAgentToolError, type DesignAgentFolder } from "./agent-target";
import { designComponentNameProblem } from "./component-registry";
import type { CanvasDocument } from "./document-model";
import { PAGE_SEED } from "./document-seeds";
import { DEFAULT_FRAME_HEIGHT, DEFAULT_FRAME_WIDTH, normalizeGeometry, stripLegacyFrameMeta } from "./document-storage";
import { rewriteFrameTitleSource } from "./frame-lifecycle";
import { assertDesignPageHasRoom } from "./frame-limits";
import { duplicateFrameGeometry, readFrameMeta } from "./frame-metadata";
import { designPageFrameFiles } from "./pages";
import { readDesignStyleSourceCatalog } from "./style-sources";

type Create = NonNullable<DesignToolInput<"design_change">["create"]>[number];
type FrameInfo = CanvasDocument["frame_info"][string];

/** One Design folder while an agent's change is made. Nothing is written yet. */
export interface DesignAgentWork {
  folder: DesignAgentFolder;
  canvas: CanvasDocument;
  draft: DesignFrameDraft;
  /** The registered components by name, and what this change adds to them. */
  components: Map<string, string>;
}

/** What a new frame is made from. */
export interface DesignAgentOrigin extends DesignPlace {
  /** How large a layer is drawn, when it could be measured. */
  size?: { width: number; height: number };
}

const invalid = (message: string) => new DesignAgentToolError("invalid", undefined, message);
/** The words of a file or folder name, for people. */
const titleOf = (name: string) => {
  const words = name.replace(/\.html$/i, "").replace(/[-_.\s]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Whether a stylesheet says what a page stands on. */
function paintsPage(css: string): boolean {
  let found = false;
  try {
    postcss.parse(css).walkDecls(/^background(?:-color)?$/i, ({ parent }) => {
      found ||= parent?.type === "rule" && (parent as postcss.Rule).selectors.some(selector => /^(?:html|body|:root)$/i.test(selector.trim()));
    });
  } catch {
    // Broken CSS is a finding of its own.
  }
  return found;
}

/** Adds a frame to the draft and to the canvas, or throws and changes neither. */
export function createDesignAgentFrame({ folder: { checkout: { root }, directory, address }, canvas, draft, components }: DesignAgentWork, create: Create, file: string, from?: DesignAgentOrigin): void {
  const parts = file.split("/"), name = parts.at(-1)!;
  if (parts.length !== 2) throw invalid(`A frame stands in the folder of its page, such as ${address}landing/${name}.`);
  const problem = designPageFolderProblem(parts[0]);
  if (problem) throw invalid(problem);
  const inDirectory = (...at: string[]) => existsSync(path.join(root, directory, ...at));
  const same = (other: string, value: string) => portableDesignName(other) === portableDesignName(value);
  if (inDirectory(file) || Object.keys(canvas.frames).some(other => same(other, file))) throw new DesignAgentToolError("exists");
  const page = canvas.pages!.find(({ folder }) => same(folder!, parts[0]!));
  if (page && page.folder !== parts[0]) throw invalid(`The folder of this page is ${address}${page.folder}/.`);
  if (!page && canvas.pages!.length >= DESIGN_MAX_PAGES) throw invalid(`A Design folder holds at most ${DESIGN_MAX_PAGES} pages.`);
  const { component, box, html } = create;
  if (component !== undefined) {
    const problem = designComponentNameProblem(component);
    if (problem) throw invalid(problem);
    if (Object.values(canvas.frame_info).some(info => (info as { component?: unknown }).component === component) || inDirectory("components", `${component}.html`))
      throw new DesignAgentToolError("exists", undefined, `<zd-${component}> is there already. Place it, or choose another name.`);
  }

  const neighbours = page ? designPageFrameFiles(canvas, page) : [];
  const copied = from && from.layer === undefined ? canvas.frame_info[from.file] : undefined;
  let title = create.title?.trim().replace(/\s+/g, " ").slice(0, 120);
  let size = { width: DEFAULT_FRAME_WIDTH, height: DEFAULT_FRAME_HEIGHT, ...from?.size };
  try {
    if (page) assertDesignPageHasRoom(page.title, neighbours.length);
    if (copied) {
      const { w, h } = canvas.frames[from!.file]!;
      size = { width: w, height: h };
      title ||= titleOf(name);
      draft.create(file, rebaseDesignHtmlReferences(rewriteFrameTitleSource(draft.source(from!.file), title), from!.file, file, { strict: true }));
    } else if (html !== undefined && /^\s*<(?:!doctype|html)\b/i.test(html)) {
      assertSafeDesignHtmlDocument(html, file);
      const document = parse(html, { sourceCodeLocationInfo: true });
      const meta = readFrameMeta(document, `${titleOf(name)}.html`);
      size = { width: meta.width, height: meta.height };
      draft.create(file, title ? rewriteFrameTitleSource(html, title) : stripLegacyFrameMeta(html, document));
      title ||= meta.title;
    } else {
      title ||= titleOf(name);
      const styles = ["tokens.css", "styles.css"].filter(name => inDirectory(name));
      // A component stands on what is around it.
      const white = component === undefined && !readDesignStyleSourceCatalog(canvas).declarations.length &&
        !styles.some(name => paintsPage(readFileSync(path.join(root, directory, name), "utf8")));
      draft.create(file, PAGE_SEED(title, styles.map(name => `../${name}`), "", white), html ?? from);
    }
  } catch (error) {
    throw error instanceof DesignAgentToolError ? error : invalid(error instanceof Error ? error.message : String(error));
  }

  const side = { width: box?.width ?? size.width, height: box?.height ?? size.height };
  const beside = from && neighbours.includes(from.file) ? from.file : neighbours.at(-1);
  const free = beside ? duplicateFrameGeometry(canvas.frames[beside]!, neighbours.map(file => canvas.frames[file]!), side) : { x: 0, y: 0, w: side.width, h: side.height, z: 0 };
  const id = () => randomUUID().replace(/-/g, "");
  if (!page) canvas.pages!.push({ id: `page_${id()}`, title: titleOf(parts[0]!), folder: parts[0]!, frames: [] });
  canvas.frames[file] = normalizeGeometry({ x: box?.x, y: box?.y }, free);
  canvas.frame_info[file] = { id: `frame_${id()}`, title, kind: copied?.kind ?? "frame", ...(component === undefined ? {} : { component }) } as FrameInfo;
  if (component !== undefined) components.set(component, file);
}
