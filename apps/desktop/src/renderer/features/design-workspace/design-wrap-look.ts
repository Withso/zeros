import type { DesignOperation } from "@zeros/design-core";
import { DESIGN_TRANSACTION_MAX_OPERATIONS } from "@zeros/design-core";
import { DESIGN_RUNTIME_DOCUMENT_BODY_ID, type DesignRuntimeNodeDetails } from "@zeros/protocol/design-runtime";

type Node = DesignRuntimeNodeDetails;
type Styles = Record<string, string>;
/** A selector and what it sets, each side and part by its own name. */
interface Rule { selector: string; styles: Map<string, string> }

/** Only these can match otherwise once a wrapper stands in between. */
const MAY_CHANGE = /[>+~*]|\bdiv\b|:(?:first|last|nth|only|empty|has)/;
const camel = (name: string) => name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
const matches = (element: Element, selector: string) => { try { return element.matches(selector); } catch { return false; } };

/** `padding: 4px` as its four sides. */
const parts = (style: CSSStyleDeclaration) => new Map(Array.from(style, (name) => [name, style.getPropertyValue(name)]));
function partsOf(name: string, value: string): Map<string, string> {
  const { style } = document.createElement("i");
  style.setProperty(name, value);
  return parts(style);
}
/** Four equal sides as `padding: 4px` again. */
function written(styles: Styles): Styles {
  const { style } = document.createElement("i");
  for (const [name, value] of Object.entries(styles)) style.setProperty(name, value);
  return Object.fromEntries((style.cssText.match(/(?:[^;"'(]|"[^"]*"|'[^']*'|\((?:[^()"']|"[^"]*"|'[^']*'|\([^()]*\))*\))+/g) ?? []).flatMap((entry) => {
    const at = entry.indexOf(":");
    return at < 0 ? [] : [[entry.slice(0, at).trim(), entry.slice(at + 1).trim()]];
  }));
}

function rulesOf(css: string): Rule[] {
  const sheet = new CSSStyleSheet(), rules: Rule[] = [];
  sheet.replaceSync(css);
  const walk = (list: CSSRuleList, parent: string | null) => {
    for (const rule of list) {
      const own = (rule as CSSStyleRule).selectorText as string | undefined;
      const selector = own === undefined || parent === null ? own : own.includes("&") ? own.replaceAll("&", `:is(${parent})`) : `:is(${parent}) ${own}`;
      if (selector !== undefined) rules.push({ selector, styles: parts((rule as CSSStyleRule).style) });
      if ("cssRules" in rule) walk((rule as CSSGroupingRule).cssRules, selector ?? parent);
    }
  };
  walk(sheet.cssRules, null);
  return rules;
}

interface Declaration { property: string; value: string; part: string; selector?: string }
/** What gives a layer one side or part: `padding` as well as `padding-left`. */
const declarationsOf = (node: Node | null, name: string) => Object.entries(node?.authoredStyles ?? {}).flatMap(([property, { value, selector }]): Declaration[] => {
  const part = property === name ? value : name.startsWith(property.split("-")[0]!) ? partsOf(property, value).get(name) : undefined;
  return part === undefined ? [] : [{ property, value, part, selector }];
});

/** What keeps the look of every layer when `wrap` puts a wrapper between a
 * parent and its layers. A rule such as `.row > .item` or `:first-child` then
 * stops matching, or starts to: the layer keeps the values it had, and the
 * wrapper takes none. `known` are the details of the parent's layers. */
export async function designKeepLookOperations(
  source: string, wrap: readonly DesignOperation[], wrapperId: string, known: readonly Node[], read: (nodeId: string) => Promise<Node | null>,
): Promise<DesignOperation[]> {
  const page = new DOMParser().parseFromString(source, "text/html");
  const find = (nodeId: string) => nodeId === DESIGN_RUNTIME_DOCUMENT_BODY_ID ? page.body : page.querySelector<HTMLElement>(`[data-oid="${CSS.escape(nodeId)}"]`);
  const parent = find(wrap.flatMap((operation) => operation.type === "node.set-html" ? [operation.nodeId] : [])[0] ?? "");
  if (!parent) return [];
  const rules = [...page.querySelectorAll("style")].flatMap((style) => rulesOf(style.textContent ?? ""));
  const seen = new Set(rules.map(({ selector }) => selector));
  // A linked stylesheet isn't part of the source. Its rules are known from
  // the layers they style.
  for (const { authoredStyles } of known) for (const [property, { selector, value }] of Object.entries(authoredStyles ?? {}))
    if (selector && !seen.has(selector)) rules.push({ selector, styles: partsOf(property, value) });

  const layers = [parent, ...parent.querySelectorAll<HTMLElement>("*")], loose = rules.filter(({ selector }) => MAY_CHANGE.test(selector));
  const before = layers.map((layer) => loose.map(({ selector }) => matches(layer, selector)));
  const set = new Map<string, Record<string, string | null>>();
  for (const operation of wrap) {
    if (operation.type === "node.set-html") find(operation.nodeId)?.insertAdjacentHTML("beforeend", operation.html);
    else if (operation.type === "node.move") find(operation.parentId)?.insertBefore(find(operation.nodeId)!, operation.beforeId ? find(operation.beforeId) : null);
    else if (operation.type === "node.set-styles") set.set(operation.nodeId, operation.styles);
  }

  const details = new Map(known.map((node) => [node.oid, node]));
  const kept = await Promise.all(layers.map(async (layer, index): Promise<[string, Styles] | null> => {
    const nodeId = layer.dataset.oid, after = loose.map(({ selector }) => matches(layer, selector));
    const lost = new Map(loose.flatMap(({ styles }, at) => before[index]![at] && !after[at] ? [...styles] : []));
    const gained = new Set(loose.flatMap(({ styles }, at) => !before[index]![at] && after[at] ? [...styles.keys()] : []));
    if (!nodeId || (!lost.size && !gained.size)) return null;
    const node = details.get(nodeId) ?? await read(nodeId), own = new Set([...Array.from(layer.style), ...Object.keys(set.get(nodeId) ?? {})]);
    const due = new Map<string, Declaration[]>();
    for (const name of new Set([...lost.keys(), ...gained])) {
      const declared = declarationsOf(node, name);
      const held = !gained.has(name) && declared.length > 0 && declared.every(({ selector }) => selector && matches(layer, selector));
      if (!own.has(name) && !held) due.set(name, declared);
    }
    const whole: Styles = {}, single: Styles = {};
    for (const [name, declared] of due) {
      const [first] = declared, shown = node?.styles[camel(name)];
      if (declared.length === 1 && [...partsOf(first!.property, first!.value).keys()].every((part) => due.get(part)?.length === 1)) whole[first!.property] = first!.value;
      else {
        // Of `padding` and `padding-left` the one that won shows in the result.
        const value = first ? declared.find(({ part }) => /auto|%/.test(part))?.part ?? shown
          : gained.has(name) ? "revert" : name.startsWith("--") ? lost.get(name) : undefined;
        if (value) single[name] = value;
      }
    }
    const styles = { ...whole, ...written(single) };
    return Object.keys(styles).length ? [nodeId, styles] : null;
  }));

  const wrapper = find(wrapperId)!, bare: Styles = {};
  for (const { selector, styles } of rules) if (matches(wrapper, selector)) for (const [name, value] of styles) {
    if (value === "initial" || wrapper.style.getPropertyValue(name) || /^border-.*(?:style|color)$/.test(name)) continue;
    bare[name] = /^(?:margin|padding|border-.*(?:width|radius))/.test(name) ? "0px" : "revert";
  }
  const operations = [...kept, Object.keys(bare).length ? [wrapperId, written(bare)] as const : null].flatMap((entry): DesignOperation[] => entry ? [{
    type: "node.set-styles", operationId: crypto.randomUUID(), nodeId: entry[0], styles: { ...entry[1] }, scope: "inline", responsiveContext: "base", stateContext: "default",
  }] : []);
  if (wrap.length + operations.length > DESIGN_TRANSACTION_MAX_OPERATIONS) throw new Error("Select fewer layers.");
  return operations;
}
