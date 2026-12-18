import { DesignSourceStore, type DesignFileHost } from "./source-store";
import { parse } from "parse5";
import postcss from "postcss";
import { designNodeElements, healDesignHtmlIdentities, identifyDesignHtmlNodes, mutateDesignNodeTextSource } from "@zeros/design-web/html";
import { mutateDesignNodeStyles } from "@zeros/design-web/css";
import { createDesignWebDocumentState } from "@zeros/design-web/revision";
import {
  DESIGN_LAYER_PROPERTIES, DESIGN_LIMITS, DesignLayerPatchSchema, DesignLayersSchema,
  type DesignLayer, type DesignLayerRequest, type DesignLayerPatch, type DesignLayerProperty, type DesignLayers,
} from "@zeros/protocol/cloud-design";

function inlineStyles(css: string | undefined) {
  const styles: DesignLayer["styles"] = {};
  if (!css) return styles;
  const rule = postcss.parse("x{" + css + "}").first;
  if (rule?.type !== "rule") throw new Error("Invalid inline styles.");
  for (const item of rule.nodes) {
    if (item.type !== "decl") continue;
    const name = item.prop.toLowerCase() as DesignLayerProperty;
    if (DESIGN_LAYER_PROPERTIES.includes(name) && item.value.length <= 256) styles[name] = item.value;
  }
  return styles;
}

/** Only authored HTML is selectable. Never resolve external resources, run
 * scripts or expose generated component children as editable source. */
function readLayerDocument(source: string, revision: string): DesignLayers {
  if (source.length > DESIGN_LIMITS.source) throw new Error("Frame exceeds edit limit.");
  const document = parse(source, { sourceCodeLocationInfo: true });
  const elements = designNodeElements(document).filter(element => element.sourceCodeLocation?.startTag);
  if (elements.length > 2048) throw new Error("Too many layers.");
  identifyDesignHtmlNodes(document);
  const depths = new Map<object, number>();
  const layers = elements.map((element): DesignLayer => {
    const attrs = new Map(element.attrs.map(attr => [attr.name, attr.value]));
    const id = attrs.get("data-oid")!.trim();
    const tag = element.tagName;
    const depth = (element.parentNode && depths.get(element.parentNode) !== undefined)
      ? depths.get(element.parentNode)! + 1 : 0;
    depths.set(element, depth);
    const leaf = element.sourceCodeLocation?.endTag && element.childNodes.every(child => child.nodeName === "#text") &&
      !tag.includes("-") && !["iframe", "object", "svg", "math", "canvas"].includes(tag);
    const text = leaf ? element.childNodes.map(child => "value" in child ? child.value : "").join("") : undefined;
    const name = attrs.get("data-name") || attrs.get("aria-label") || text?.trim() || attrs.get("id") || tag;
    return {
      id, tag, depth, title: name.slice(0, 120), styles: inlineStyles(attrs.get("style")),
      ...(text !== undefined && text.length <= 16_384 ? { text } : {}),
    };
  });
  const result = DesignLayersSchema.parse({ revision, layers });
  if (Buffer.byteLength(JSON.stringify(result)) > DESIGN_LIMITS.bytes - 1024) throw new Error("Too many layer details.");
  return result;
}

function editLayerDocument(source: string, before: DesignLayers, nodeId: string, patch: DesignLayerPatch) {
  const layer = before.layers.find(item => item.id === nodeId);
  if (!layer || (patch.text !== undefined && layer.text === undefined)) throw new Error("Unsupported layer edit.");
  DesignLayerPatchSchema.parse(patch);
  let next = healDesignHtmlIdentities(source, { native: true, only: new Set([nodeId]) }).source;
  if (patch.text !== undefined) next = mutateDesignNodeTextSource(next, nodeId, patch.text);
  if (patch.styles && Object.keys(patch.styles).length) {
    const entryFile = "frame.html";
    const state = createDesignWebDocumentState({ documentId: "frame", entryFile, files: { [entryFile]: next } });
    next = mutateDesignNodeStyles(state, { nodeId, styles: patch.styles, scope: "inline" }).files[entryFile]!;
  }
  return next;
}

/** Keep parsing out of the source transport and its lightweight consumers. */
export class DesignLayerStore extends DesignSourceStore {
  layers(host: DesignFileHost, request: DesignLayerRequest, live: () => boolean): Promise<DesignLayers> {
    return this.access(host, request.params, live, (current, snapshot) => {
      const before = readLayerDocument(current.source, current.revision);
      if (request.op === "design.layers.read") return { result: before };
      const { nodeId, patch } = request.params;
      const source = editLayerDocument(current.source, before, nodeId, patch);
      const result = readLayerDocument(source, snapshot(source).revision);
      // Validate the result before publishing. An attribute or text operation
      // must never move an identity, erase descendants or change the tree.
      if (result.layers.length !== before.layers.length ||
          result.layers.some((item, i) => item.id !== before.layers[i]?.id || item.depth !== before.layers[i]?.depth) ||
          (patch.text !== undefined && result.layers.find(item => item.id === nodeId)?.text !== patch.text))
        throw new Error("Edit changed layer structure.");
      return { result, source };
    });
  }
}
