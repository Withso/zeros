import { updateLibrary } from "./library";
import { designFrameCopyTitle } from "@zeros/protocol/design-pages";
import { DESIGN_HISTORY_ENTRY_LIMIT } from "@zeros/protocol/design-runtime";
import { designCaptureFrameSource } from "./frame-capture";
import { designComponentRegistry } from "./component-registry";
import { createHash, randomUUID } from "node:crypto";
import { healDesignHtmlIdentities, mutateDesignNodeHtmlSource } from "@zeros/design-web/html";
import { designCanvasItemsWithinLimits, readDesignCanvasPageItems, type DesignCanvasItem } from "@zeros/protocol/design-canvas-items";
import { DESIGN_LIMITS, type BoardResult, type DesignBoardRequest } from "@zeros/protocol/cloud-design";
import { previewScene, registeredFrameSource } from "./canvas-file";
import { parseDesignManifest } from "./manifest";
import { DesignLayerStore, readLayerDocument } from "./layer-document";
import { requireContainer, structureEdit } from "./layer-structure";
import { FRAME_SEED, TEXT_FRAME_SEED } from "./document-seeds";
import { readDesignStyleSourceCatalog } from "./style-catalog";
import { DesignSourceConflict, type DesignFileHost } from "./source-store";

type Change = { path: string; before: string | null; after: string | null };
type Inverse = { owner: string; revision: string; changes: Change[]; bytes: number };
type Page = { title: string; id: string; folder: string; frames: string[]; items?: DesignCanvasItem[] };
type Canvas = { pages: Page[]; frames: Record<string, { source: string; component?: string; z?: number; title: string }> };
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const reverse = (changes: Change[]) => [...changes].reverse().map(({ path, before, after }) => ({ path, before: after, after: before }));

async function publish(host: DesignFileHost, changes: Change[], live: () => boolean) {
  const write = ({ path, before, after }: Change) => before === null ? host.create?.(path, after!)
    : after === null ? host.remove?.(path, before) : host.replace(path, before, after);
  const applied: Change[] = [];
  try {
    for (const change of changes) {
      if (!live() || !await write(change)) throw new DesignSourceConflict();
      applied.push(change);
    }
  } catch (error) {
    // Publish the destination before removing a source. Compensation must
    // never replace a third party's intervening edit or remove its only copy.
    for (const change of reverse(applied)) if (!await write(change)) throw new DesignSourceConflict();
    throw error;
  }
}

export class DesignBoardStore extends DesignLayerStore {
  private readonly inverses = new Map<string, Inverse>();
  private bytes = 0;

  library(host: DesignFileHost, action: import("@zeros/protocol/cloud-design").DesignLibraryAction, live: () => boolean) {
    return this.serialize(() => updateLibrary(host, action, live, publish));
  }

  board(host: DesignFileHost, request: DesignBoardRequest, live: () => boolean): Promise<BoardResult> {
    return this.serialize(async () => {
      const { directory, directoryId, workspaceId, repository, pageId, revision, action } = request.params;
      const owner = JSON.stringify([workspaceId, repository, directory, directoryId, pageId]);
      const manifestPath = directory + "/meta/design.toml";
      if (!live()) throw new DesignSourceConflict();
      const registration = await host.read(manifestPath);
      const manifest = parseDesignManifest(registration);
      if (!live() || manifest?.version !== 3 || manifest.id !== directoryId) throw new DesignSourceConflict();
      const path = directory + "/meta/" + manifest.canvas;
      const before = await host.read(path);
      if (digest(before) !== revision || !live()) throw new DesignSourceConflict();
      const scene = previewScene(before);
      const doc: Canvas = JSON.parse(before);
      const page = doc.pages.find(p => p.id === pageId);
      if (!page && action.kind !== "restore") throw new DesignSourceConflict();
      const changes: Change[] = [];
      let frameId: string | undefined;
      let frameIds: string[] | undefined;
      let nextPage: string | undefined;
      let itemId: string | undefined;
      const frame = async (id: string, expected: string) => {
        if (!page?.frames.includes(id)) throw new DesignSourceConflict();
        const file = registeredFrameSource(before, id);
        const result = await this.run(host, { type: "WORKSPACE_REQUEST", id: randomUUID(), op: "design.source.read",
          params: { workspaceId, repository, directory, directoryId, frameId: id } }, live);
        if (result.revision !== expected) throw new DesignSourceConflict();
        return { file, source: result.source, document: readLayerDocument(result.source, expected) };
      };
      if (action.kind === "restore") {
        const inverse = this.inverses.get(action.token);
        if (inverse?.owner !== owner || inverse.revision !== revision) throw new DesignSourceConflict();
        changes.push(...inverse.changes);
      } else if (!page) throw new DesignSourceConflict();
      else if (action.kind === "move" || action.kind === "link") {
        if (action.from === action.to || !page.frames.includes(action.from)) throw new DesignSourceConflict();
        const target = await frame(action.to, action.destinationRevision);
        const destination = directory + "/" + target.file;
        if (action.kind === "link") {
          const name = doc.frames[action.from]?.component;
          if (!name || doc.frames[action.to]?.component || designComponentRegistry({ frame_info: scene.components }).files.get(name)
              !== registeredFrameSource(before, action.from)) throw new DesignSourceConflict();
          requireContainer(target.document, action.parent);
          const source = healDesignHtmlIdentities(target.source, { native: true, only: new Set([action.parent]) }).source;
          const id = "instance-" + randomUUID();
          const after = mutateDesignNodeHtmlSource(source, action.parent, `<zd-${name} data-oid="${id}"></zd-${name}>`, "append", target.file);
          if (!readLayerDocument(after, revision).layers.some(item => item.id === id)) throw new DesignSourceConflict();
          changes.push({ path: destination, before: target.source, after });
        } else {
          const origin = await frame(action.from, action.sourceRevision);
          const items = action.ids.map(nodeId => ({ nodeId, duplicate: "copy-" + randomUUID() }));
          const paste = structureEdit(target, action.parent, { kind: "paste", items,
            from: { frameId: action.from, revision: action.sourceRevision } }, origin, true,
            doc.frames[action.to]?.component ? undefined : designComponentRegistry({ frame_info: scene.components }).files);
          const erase = structureEdit(origin, action.ids[0]!, { kind: "delete", ids: action.ids });
          paste.validate(readLayerDocument(paste.source, revision));
          erase.validate(readLayerDocument(erase.source, revision));
          changes.push({ path: destination, before: target.source, after: paste.source },
            { path: directory + "/" + origin.file, before: origin.source, after: erase.source });
        }
      } else {
        if (action.kind === "page") {
          if (action.operation === "remove") {
            if (page.frames.length || page.items?.length || doc.pages.length === 1) throw new DesignSourceConflict();
            doc.pages.splice(doc.pages.indexOf(page), 1);
            nextPage = doc.pages[0]!.id;
          } else {
            const title = action.title;
            if (!title || doc.pages.some(other => other !== (action.operation === "rename" ? page : null) &&
                other.title.toLowerCase() === title.toLowerCase())) throw new DesignSourceConflict();
            if (action.operation === "add") {
              nextPage = "page-" + randomUUID();
              doc.pages.push({ id: nextPage, title, folder: nextPage, frames: [] });
            } else page.title = title;
          }
        } else if (action.kind === "frames") {
          const { changes: edits, operation } = action;
          const members = new Set(page.frames);
          if (edits.some(edit => !members.has(edit.id))) throw new DesignSourceConflict();
          const ids = new Set(edits.map(edit => edit.id));
          if (operation === "remove") {
            if (edits.some(({ id }) => doc.frames[id]?.component)) throw new DesignSourceConflict();
            page.frames = page.frames.filter(id => !ids.has(id));
            for (const id of ids) delete doc.frames[id];
          } else if (operation === "front" || operation === "back") {
            const order = page.frames.map((id, i) => ({ id, z: doc.frames[id]!.z ?? i }));
            const direction = operation === "front" ? 1 : -1;
            order.sort((a, b) => direction * (Number(ids.has(a.id)) - Number(ids.has(b.id))) || a.z - b.z);
            page.frames = order.map(({ id }, z) => { doc.frames[id]!.z = z; return id; });
          } else {
            for (const { id, ...patch } of edits) {
              const original = doc.frames[id]!;
              if (operation === "duplicate") {
                if (original.component) throw new DesignSourceConflict();
                const from = registeredFrameSource(before, id);
                const content = await host.read(directory + "/" + from);
                if (!live() || typeof content !== "string") throw new DesignSourceConflict();
                const copyId = "frame-" + randomUUID();
                const source = page.folder + "/" + copyId + ".html";
                const title = patch.title ?? designFrameCopyTitle(original.title, page.frames.map(frameId => doc.frames[frameId]!.title));
                doc.frames[copyId] = { ...original, ...patch, title, source, z: page.frames.length };
                page.frames.push(copyId);
                changes.push({ path: directory + "/" + source, before: null, after: content });
                (frameIds ??= []).push(copyId);
              } else Object.assign(original, patch);
            }
            frameId = frameIds?.[0];
          }
        } else if (action.kind === "create") {
          frameId = "frame-" + randomUUID();
          const file = page.folder + "/" + frameId + ".html";
          const { x, y, width, height, tool } = action;
          const title = tool === "text" ? "Text" : tool === "rectangle" ? "Rectangle" : action.preset ?? "Frame";
          const entry = { kind: tool === "text" ? "text" : "html", title, x, y, width, height, source: file };
          doc.frames[frameId] = entry;
          page.frames.push(frameId);
          const seeded = tool === "text"
            ? TEXT_FRAME_SEED(title, frameId, action.text ?? "", width, height, action.fixedSize ?? false, "../tokens.css")
            : FRAME_SEED(title, frameId, width, height, "../tokens.css", readDesignStyleSourceCatalog(doc).declarations.length > 0);
          if (action.fragment !== undefined && tool !== "frame") throw new DesignSourceConflict();
          const after = action.fragment === undefined ? seeded : designCaptureFrameSource(seeded, frameId + "-main", action.fragment, file);
          changes.push({ path: directory + "/" + file, before: null, after });
        } else {
          const ids = new Set(Object.keys(doc.frames));
          const items = page.items ??= [];
          const id = action.kind === "put" ? action.item.id : action.id;
          const index = items.findIndex(item => item.id === id);
          if (action.kind === "put" && action.create) {
            if (index !== -1) throw new DesignSourceConflict();
            items.push(action.item);
          } else {
            const old = items[index];
            if (!old || (old.kind !== "note" && old.kind !== "live")) throw new DesignSourceConflict();
            if (action.kind === "remove") items.splice(index, 1);
            else if (old.kind !== action.item.kind) throw new DesignSourceConflict();
            else items[index] = { ...old, ...action.item };
          }
          for (const p of doc.pages) if (p.items && readDesignCanvasPageItems(p.items, ids).issues.length)
            throw new DesignSourceConflict();
          if (!designCanvasItemsWithinLimits(items)) throw new Error("Page item limit exceeded.");
          itemId = id;
        }
        const after = JSON.stringify(doc, null, 2) + "\n";
        previewScene(after);
        changes.push({ path, before, after });
      }
      const bytes = changes.reduce((sum, entry) => sum + 2 * ((entry.before?.length ?? 0) + (entry.after?.length ?? 0)), 0);
      if (bytes > 4 * 1024 * 1024 || changes.some(entry => entry.path !== path && (entry.after?.length ?? 0) > DESIGN_LIMITS.source))
        throw new Error("Edit exceeds history limit.");
      if (await host.read(manifestPath) !== registration || await host.read(path) !== before) throw new DesignSourceConflict();
      for (const entry of changes) {
        if (entry.path !== path && entry.before !== null && await host.read(entry.path) !== entry.before)
          throw new DesignSourceConflict();
      }
      await publish(host, changes, live);
      if (action.kind === "restore") {
        this.bytes -= this.inverses.get(action.token)!.bytes;
        this.inverses.delete(action.token);
      }
      const canvasRevision = digest(changes.find(entry => entry.path === path)?.after ?? before);
      const restore = randomUUID();
      this.inverses.set(restore, { owner, revision: canvasRevision, changes: reverse(changes), bytes });
      this.bytes += bytes;
      while (this.inverses.size > DESIGN_HISTORY_ENTRY_LIMIT || this.bytes > 4 * 1024 * 1024) {
        const [token, entry] = this.inverses.entries().next().value!;
        this.bytes -= entry.bytes;
        this.inverses.delete(token);
      }
      return { canvasRevision, restore, frameId, itemId, ...(frameIds && { frameIds }), ...(nextPage && { pageId: nextPage }) };
    });
  }
}
