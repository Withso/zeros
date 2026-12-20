import { DESIGN_HISTORY_ENTRY_LIMIT } from "@zeros/protocol/design-runtime";
import { previewScene } from "./canvas-file";
import { designComponentRegistry } from "./component-registry";
import { requireContainer, structureEdit } from "./layer-structure";
import { randomUUID } from "node:crypto";
import { componentInheritedValues, parseComponentOptionValue, readComponentDeclaration } from "@zeros/design-core/component-options";
import type { DesignFrameInstances } from "@zeros/protocol/design-catalog";
import { DesignSourceConflict, DesignSourceStore, type DesignFileHost } from "./source-store";
import { parse } from "parse5";
import postcss from "postcss";
import { designNodeElements, healDesignHtmlIdentities, healDesignHtmlIdentitiesForEdit, mutateDesignNodeDuplicateSource, mutateDesignNodeMoveSource, identifyDesignHtmlNodes, mutateDesignNodeAttributeSource, mutateDesignNodeTextSource } from "@zeros/design-web/html";
import { mutateDesignNodeStyles } from "@zeros/design-web/css";
import { createDesignWebDocumentState } from "@zeros/design-web/revision";
import {
  DESIGN_LAYER_PROPERTIES, DESIGN_LIMITS, DesignLayerPatchSchema, DesignLayersSchema,
  type DesignLayer, type DesignLayerBox, type DesignLayerRequest, type DesignLayerPatch, type DesignLayerProperty, type DesignLayers,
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
export function readLayerDocument(source: string, revision: string): DesignLayers {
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

interface Inspection {
  styleTable?: DesignLayers["styleTable"];
  source: string;
  boxes: (DesignLayerBox & { id: string })[];
  instances?: DesignFrameInstances;
}

function instanceDeclaration(instances: DesignFrameInstances | undefined, layer: DesignLayer) {
  const host = instances?.hosts[layer.id];
  const component = host && instances?.components[host.component];
  if (!host || !component || component.exceeds || layer.tag !== "zd-" + host.component) return;
  const { declaration, problems } = readComponentDeclaration(component.elements.map(element => ({ ...element, offset: 0 })));
  if (problems.some(problem => problem.severity === "error")) return;
  return { declaration, host };
}

function instanceOptions(instances: DesignFrameInstances | undefined, layer: DesignLayer, advanced = false) {
  const details = instanceDeclaration(instances, layer);
  if (!details) return [];
  const { declaration, host } = details;
  const inherited = componentInheritedValues(declaration, host.attributes["zd-variant"]);
  return declaration.options.filter(option => option.kind !== "slot" && (advanced || option.kind !== "easing")).map(option => {
    const raw = inherited.get(option.name) ?? option.default;
    const fallback = typeof raw === "object" ? raw.curve + " " + raw.duration + "ms" : String(raw);
    const overridden = Object.hasOwn(host.attributes, option.name);
    return { option, name: option.name, fallback, overridden, value: overridden ? host.attributes[option.name]! : fallback };
  }).slice(0, 32);
}

function applyInlineStyles(html: string, nodeId: string, styles: Record<string, string | null>) {
  const entryFile = "frame.html";
  const state = createDesignWebDocumentState({ documentId: "frame", entryFile, files: { [entryFile]: html } });
  return mutateDesignNodeStyles(state, { nodeId, styles, scope: "inline" }).files[entryFile]!;
}

function editLayerDocument(source: string, before: DesignLayers, nodeId: string, patch: DesignLayerPatch, instances?: DesignFrameInstances) {
  const layer = before.layers.find(item => item.id === nodeId);
  if (!layer || (patch.text !== undefined && layer.text === undefined)) throw new Error("Unsupported layer edit.");
  if (patch.transfer) {
    const { parentId, duplicate, beforeId, styles } = patch.transfer;
    requireContainer(before, parentId);
    const transfer = (html: string) => mutateDesignNodeMoveSource(
      duplicate ? mutateDesignNodeDuplicateSource(html, nodeId, duplicate) : html,
      duplicate ?? nodeId, parentId, beforeId ?? null);
    const operands = new Set([nodeId, parentId]);
    if (beforeId) operands.add(beforeId);
    const moved = transfer(healDesignHtmlIdentitiesForEdit(source, operands, transfer, nodeId).source);
    if (!styles) return moved;
    return applyInlineStyles(moved, duplicate ?? nodeId, styles);
  }
  const operands = new Set([nodeId, ...patch.updates?.map(update => update.nodeId) ?? []]);
  if (before.layers.filter(item => operands.has(item.id)).length !== operands.size) throw new DesignSourceConflict();
  let next = healDesignHtmlIdentities(source, { native: true, only: operands }).source;
  if (patch.name !== undefined) next = mutateDesignNodeAttributeSource(next, nodeId, "data-name", patch.name);
  if (patch.variant !== undefined) {
    const details = instanceDeclaration(instances, layer);
    if (!details || (patch.variant && !details.declaration.variants.some(v => v.name === patch.variant))) throw new DesignSourceConflict();
    next = mutateDesignNodeAttributeSource(next, nodeId, "zd-variant", patch.variant);
  }
  if (patch.slot !== undefined) {
    const parent = before.layers.slice(0, before.layers.indexOf(layer)).reverse().find(l => l.depth < layer.depth);
    const details = parent && instanceDeclaration(instances, parent);
    if (!details || (patch.slot && !details.declaration.options.some(o => o.kind === "slot" && o.name === patch.slot))) throw new DesignSourceConflict();
    next = mutateDesignNodeAttributeSource(next, nodeId, "slot", patch.slot);
  }
  if (patch.text !== undefined) next = mutateDesignNodeTextSource(next, nodeId, patch.text);
  if (patch.options) {
    const declared = instanceOptions(instances, layer, true);
    for (const [name, value] of Object.entries(patch.options)) {
      const field = declared.find(item => item.name === name);
      if (!field || (value !== null && !parseComponentOptionValue(field.option, value).ok)) throw new Error("Invalid component option.");
      next = mutateDesignNodeAttributeSource(next, nodeId, name, value);
    }
  }
  const changes = new Map(patch.updates?.map(update => [update.nodeId, update.styles]));
  if (patch.move || Object.keys(patch.styles ?? {}).length) {
    const translate = patch.move && `${patch.move.x}px ${patch.move.y}px`;
    changes.set(nodeId, { ...changes.get(nodeId), ...patch.styles, ...(translate ? { translate } : {}) });
  }
  for (const [id, styles] of changes) next = applyInlineStyles(next, id, styles);
  return next;
}

type Inverse = { source: string; revision: string; nodeId: string; canvas: string };

/** Keep exact inverses in the VM. A token can only reverse its own change at
 * the expected workspace, file and canvas revision, including after a reconnect. */
export class DesignLayerStore extends DesignSourceStore {
  private readonly history = new Map<string, Inverse>();
  private retained = 0;

  async layers(host: DesignFileHost, request: DesignLayerRequest, live: () => boolean,
    inspect?: (optionsOnly: boolean) => Promise<Inspection>): Promise<DesignLayers> {
    const { params } = request;
    const edit = request.op === "design.layers.apply" ? request.params : undefined;
    if (edit) {
      DesignLayerPatchSchema.parse(edit.patch);
      if (edit.patch.structure && (params.tools !== 3 || !params.layout)) throw new Error("Structure editing unavailable.");
      if ((edit.patch.transfer || edit.patch.updates) && (!params.tools || !params.layout)) throw new Error("Canvas tools required.");
      if (!params.layout && (edit.patch.move || edit.patch.restore || edit.patch.options)) throw new Error("Layout required.");
    }
    const declared = edit && (edit.patch.options || edit.patch.variant !== undefined || edit.patch.slot !== undefined) && inspect ? await inspect(true) : undefined;
    let inverse: Inverse | undefined;
    let published = "";
    const result = await this.access<DesignLayers>(host, params, live, async (current, snapshot, file, canvas) => {
      published = current.source;
      const before = readLayerDocument(current.source, current.revision);
      if (!edit) return { result: before };
      const { nodeId, patch } = edit;
      if (declared && declared.source !== current.source) throw new DesignSourceConflict();
      const restore = patch.restore ? this.history.get(patch.restore) : undefined;
      if (patch.restore && (!restore || restore.revision !== current.revision || restore.nodeId !== nodeId ||
          restore.canvas !== params.revision)) throw new DesignSourceConflict();
      const action = patch.structure;
      let from;
      if (action?.kind === "paste") {
        const { workspaceId, directory, directoryId, repository, revision } = params;
        const { frameId, revision: expected } = action.from;
        // Resolve a second registered frame under the same owner while this
        // destination holds the write queue. No client-supplied paths or HTML.
        const origin = frameId === params.frameId ? { ...current, file } : await this.access(host,
          { workspaceId, directory, directoryId, repository, revision, frameId }, live, (result, _, file) => ({ result: { ...result, file } }));
        if (origin.revision !== expected) throw new DesignSourceConflict();
        from = { file: origin.file, source: origin.source, document: frameId === params.frameId ? before : readLayerDocument(origin.source, expected) };
      }
      const components = from && from.file !== file && from.source.includes("<zd-") ? previewScene(canvas).components : undefined;
      const links = components && !Object.hasOwn(components, file) ? designComponentRegistry({ frame_info: components }).files : undefined;
      const change = action && structureEdit({ file, source: current.source, document: before }, nodeId, action, from, false, links);
      let source = change?.source ?? restore?.source ?? editLayerDocument(current.source, before, nodeId, patch, declared?.instances);
      if (action?.kind === "insert" && action.positionParent)
        source = applyInlineStyles(source, nodeId, { position: "relative" });
      const result = readLayerDocument(source, snapshot(source).revision);
      if (change) change.validate(result);
      else if (patch.transfer) {
        const { parentId, duplicate } = patch.transfer;
        const index = before.layers.findIndex(item => item.id === nodeId);
        const root = before.layers[index]!;
        let size = 1;
        while ((before.layers[index + size]?.depth ?? -1) > root.depth) size++;
        const moved = result.layers.findIndex(item => item.id === (duplicate ?? nodeId));
        const movedRoot = result.layers[moved];
        const parent = movedRoot && result.layers.slice(0, moved).reverse().find(item => item.depth < movedRoot.depth);
        const retained = new Set(result.layers.map(item => item.id));
        if (parent?.id !== parentId || result.layers.length !== before.layers.length + (duplicate ? size : 0) ||
            before.layers.some(item => !retained.has(item.id)))
          throw new Error("Transfer would change the layer tree.");
      } else if (!restore && (result.layers.length !== before.layers.length ||
          result.layers.some((item, i) => item.id !== before.layers[i]?.id || item.depth !== before.layers[i]?.depth) ||
          (patch.text !== undefined && result.layers.find(item => item.id === nodeId)?.text !== patch.text)))
        throw new Error("Edit changed layer structure.");
      if (params.layout && source !== current.source) {
        inverse = { source: current.source, revision: result.revision, canvas: params.revision, nodeId };
      }
      published = source;
      return { result, source };
    });
    if (inverse) {
      if (edit?.patch.restore) {
        const consumed = this.history.get(edit.patch.restore);
        if (consumed) this.retained -= consumed.source.length * 2;
        this.history.delete(edit.patch.restore);
      }
      result.restore = randomUUID();
      this.history.set(result.restore, inverse);
      this.retained += inverse.source.length * 2;
      while (this.history.size > DESIGN_HISTORY_ENTRY_LIMIT || this.retained > 4 * 1024 * 1024) {
        const [key, record] = this.history.entries().next().value!;
        this.history.delete(key);
        this.retained -= record.source.length * 2;
      }
    }
    if (params.tools === 3 && params.layout) result.structure = true;
    if (!params.layout || !inspect || !live()) return result;
    // Measurement is optional. A renderer failure after publication must
    // never turn an acknowledged save into a retryable write.
    const measured = await inspect(false).catch(() => undefined);
    if (!measured || measured.source !== published || !live()) return result;
    const boxes = new Map(measured.boxes.map(({ id, ...box }) => [id, box]));
    const ancestry: DesignLayer[] = [];
    const slots = new Map<string, string[]>();
    const elements = params.editing && measured.instances
      ? designNodeElements(parse(published, { sourceCodeLocationInfo: true })).filter(e => e.sourceCodeLocation?.startTag) : [];
    const layers = result.layers.map((layer, index) => {
      ancestry.length = layer.depth;
      const parent = ancestry.at(-1);
      ancestry.push(layer);
      const details = params.editing && instanceDeclaration(measured.instances, layer);
      const variants = details?.declaration.variants.map(v => v.name);
      if (details) slots.set(layer.id, details.declaration.options.filter(o => o.kind === "slot").map(o => o.name));
      const available = parent && slots.get(parent.id);
      const slot = elements[index]?.attrs.find(a => a.name === "slot")?.value;
      const options = instanceOptions(measured.instances, layer, params.editing).map(({ name, fallback, value, overridden, option }) => {
        const choices = params.editing && (option.kind === "choice" ? option.choices : option.kind === "boolean" ? ["true", "false"] : undefined);
        return { name, fallback, value, overridden, ...(choices && { choices }) };
      });
      return { ...layer, box: boxes.get(layer.id), ...(options.length ? { options } : {}),
        ...(variants?.length && { variants, variant: details?.host.attributes["zd-variant"] }),
        ...(available?.length && { slots: available, slot }) };
    });
    const enriched = DesignLayersSchema.safeParse({ ...result, layers, ...(params.tools && measured.styleTable ? { styleTable: measured.styleTable } : {}) });
    return enriched.success && Buffer.byteLength(JSON.stringify(enriched.data)) <= DESIGN_LIMITS.bytes - 1024
      ? enriched.data : result;
  }
}
