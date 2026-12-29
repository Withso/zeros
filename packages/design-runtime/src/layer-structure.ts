import { parse } from "parse5";
import { designTransferStyles, rebaseDesignHtmlReferences } from "@zeros/design-web";
import { assertDesignRelocationSource, carryDesignStyles } from "./layer-relocation";
import type { DesignLayers, DesignStructure } from "@zeros/protocol/cloud-design";
import {
  assertSafeDesignHtmlFragment, designDuplicateReader, healDesignHtmlIdentities, healDesignHtmlIdentitiesForEdit,
  mutateDesignNodeDeleteSource, mutateDesignNodeHtmlSource, remapDesignStyleElements,
} from "@zeros/design-web/html";
import { escapeText } from "./source";
import { DesignSourceConflict } from "./source-store";

export function requireContainer(doc: DesignLayers, id: string) {
  const layer = doc.layers.find(item => item.id === id);
  if (!layer || !/^(?:div|section|main|article|header|footer|aside|nav|form|figure|fieldset|li|address|blockquote)$/.test(layer.tag))
    throw new Error("Select a container.");
}

function selectedSubtrees(doc: DesignLayers, ids: string[]) {
  const roots = new Set(ids);
  const selected = new Set<string>();
  let depth = Infinity;
  for (const layer of doc.layers) {
    if (layer.depth <= depth) depth = Infinity;
    if (roots.has(layer.id)) {
      if (depth !== Infinity || layer.depth === 0) throw new Error("Select independent child layers.");
      depth = layer.depth;
      roots.delete(layer.id);
    }
    if (depth !== Infinity) selected.add(layer.id);
  }
  if (roots.size) throw new DesignSourceConflict();
  return selected;
}

type Frame = { file: string; source: string; document: DesignLayers };

export function structureEdit(target: Frame, nodeId: string, action: DesignStructure, from: Frame = target, moving = false, components?: ReadonlyMap<string, string>) {
  const { source, document } = target;
  const removed = new Set<string>();
  const created: string[] = [];
  let added = 0;
  let next: string;
  if (action.kind === "delete") {
    if (action.ids[0] !== nodeId) throw new Error("Selection changed.");
    for (const id of selectedSubtrees(document, action.ids)) removed.add(id);
    const erase = (html: string) => action.ids.reduce(mutateDesignNodeDeleteSource, html);
    next = erase(healDesignHtmlIdentitiesForEdit(source, new Set(action.ids), erase, nodeId).source);
  } else if (action.kind === "insert") {
    requireContainer(document, nodeId);
    const fragment = '<div data-oid="' + action.id + '" style="' + action.style + '">' + escapeText(action.text ?? "") + '</div>';
    next = mutateDesignNodeHtmlSource(healDesignHtmlIdentities(source, { native: true, only: new Set([nodeId]) }).source,
      nodeId, fragment, "append");
    created.push(action.id);
    added = 1;
  } else {
    if (action.kind === "paste") requireContainer(document, nodeId);
    else if (action.items[0]?.nodeId !== nodeId) throw new Error("Selection changed.");
    const nodes = selectedSubtrees(from.document, action.items.map(item => item.nodeId));
    added = nodes.size;
    const original = healDesignHtmlIdentities(from.source, { native: true, only: nodes }).source;
    // Apply offsets from the end so earlier spans keep their authored bytes.
    const crossFrame = from.file !== target.file;
    const duplicate = designDuplicateReader(original, crossFrame && !moving ? designTransferStyles : undefined);
    const retainIds = moving && !document.layers.some(layer => nodes.has(layer.id));
    const copies = action.items.map(item => {
      if (retainIds) {
        const { span, offset } = duplicate(item.nodeId, item.duplicate);
        created.push(item.nodeId);
        return { span, offset, transfer: undefined, ids: new Map<string, string>(), fragment: original.slice(span.startOffset, span.endOffset) };
      }
      created.push(item.duplicate);
      return duplicate(item.nodeId, item.duplicate);
    }).sort((a, b) => a.offset - b.offset);
    if (action.kind === "paste") {
      const parent = healDesignHtmlIdentities(source, { native: true, only: new Set([nodeId]) }).source;
      const document = crossFrame ? parse(original, { sourceCodeLocationInfo: true }) : undefined;
      if (document) for (const item of action.items) assertDesignRelocationSource(document, item.nodeId, components);
      const markup = copies.map(item => item.fragment).join("");
      const fragment = crossFrame ? rebaseDesignHtmlReferences(markup, from.file, target.file, { strict: true }) : markup;
      next = mutateDesignNodeHtmlSource(parent, nodeId, fragment, "append", target.file);
      if (document) next = carryDesignStyles(document, original, from.file, copies.map(copy => copy.span),
        next, target.file, assertSafeDesignHtmlFragment, moving ? undefined : copies.map(copy => copy.transfer!));
    } else {
      next = original;
      for (const { offset, fragment } of copies.reverse()) next = next.slice(0, offset) + fragment + next.slice(offset);
    }
    if (from.file === target.file)
      next = remapDesignStyleElements(next, new Map(copies.flatMap(copy => [...copy.ids])), true);
  }
  return { source: next, validate(result: DesignLayers) {
    const retained = new Set(result.layers.map(layer => layer.id));
    if (retained.size !== document.layers.length - removed.size + added ||
        document.layers.some(layer => retained.has(layer.id) === removed.has(layer.id)) ||
        created.some(id => !retained.has(id) || document.layers.some(layer => layer.id === id)))
      throw new Error("Edit would change unrelated layers.");
    if (action.kind === "insert" || action.kind === "paste") {
      const stack: string[] = [];
      for (const layer of result.layers) {
        if (created.includes(layer.id) && stack[layer.depth - 1] !== nodeId) throw new Error("Invalid destination.");
        stack[layer.depth] = layer.id;
      }
    }
  } };
}
