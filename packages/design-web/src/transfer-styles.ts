import type { DefaultTreeAdapterTypes } from "parse5";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { remapDesignSelectors } from "./html";

type Element = DefaultTreeAdapterTypes.Element;
const attribute = (element: Element, name: string) => element.attrs.find(attr => attr.name === name)?.value;
const inherited = /^(?:color|font(?:-.+)?|line-height|letter-spacing|word-spacing|text-align|text-transform|white-space|--.+)$/i;

function positionMatch(part: selectorParser.Pseudo, element: Element): boolean | undefined {
  const position = /^:(first|last|only|nth|nth-last)-(child|of-type)$/.exec(part.value.toLowerCase());
  if (!position || !element.parentNode) return;
  const siblings = element.parentNode.childNodes.filter(node => "tagName" in node &&
    (position[2] === "child" || node.tagName === element.tagName));
  if (position[1] === "only") return siblings.length === 1;
  const index = siblings.indexOf(element);
  const rank = position[1]!.endsWith("last") ? siblings.length - index : index + 1;
  if (!position[1]!.startsWith("nth")) return rank === 1;

  const formula = part.nodes.join(",").toLowerCase().replace(/\s/g, "");
  if (formula === "odd") return rank % 2 === 1;
  if (formula === "even") return rank % 2 === 0;
  if (/^[+-]?\d+$/.test(formula)) return rank === Number(formula);
  const terms = /^([+-]?)(\d*)n([+-]\d+)?$/.exec(formula);
  if (!terms) return;
  const step = (terms[1] === "-" ? -1 : 1) * Number(terms[2] || 1);
  const offset = rank - Number(terms[3] ?? 0);
  return step === 0 ? offset === 0 : offset / step >= 0 && offset % step === 0;
}

function matches(part: selectorParser.Node, element: Element): boolean {
  if (part.type === "attribute") {
    const value = attribute(element, part.attribute);
    return part.operator ? part.operator === "=" && value === part.value : value !== undefined;
  }
  if (part.type === "class") return attribute(element, "class")?.split(/\s+/).includes(part.value) ?? false;
  if (part.type === "id") return attribute(element, "id") === part.value;
  if (part.type === "pseudo" && [":is", ":where"].includes(part.value))
    return part.nodes.some(branch => branch.nodes.every(node => node.type === "universal" || matches(node, element)));
  if (part.type === "pseudo") return positionMatch(part, element) ?? (part.value === ":root" && element.tagName === "html");
  return part.type === "tag" && part.value === element.tagName;
}

function inherit(rule: postcss.Rule, from: postcss.Rule) {
  for (const decl of from.nodes) {
    if (decl.type === "decl" && inherited.test(decl.prop)) rule.append(decl.clone({ important: false }));
  }
}

// A previous paste limited its rules to the old root and its descendants.
// A child leaving that root gets a new limit, keeping the original selector.
function scopeRoot(node: selectorParser.Node) {
  if (node.type !== "pseudo" || node.value !== ":where" || node.nodes.length !== 2) return;
  const [self, descendants] = node.nodes;
  const root = self?.first;
  if (self?.nodes.length !== 1 || root?.type !== "attribute" || root.attribute !== "data-oid" || root.operator !== "=") return;
  if (descendants?.nodes.length === 3 && descendants.first.type === "attribute" &&
    descendants.first.attribute === "data-oid" && descendants.first.operator === "=" && descendants.first.value === root.value &&
    descendants.nodes[1]?.value === " " && descendants.last.type === "universal") return root.value;
}

function constrain(selector: selectorParser.Selector, index: number, limit: selectorParser.Selector["first"]) {
  const subject = selector.nodes[index]!;
  if (subject.type === "tag" || subject.type === "universal") selector.insertAfter(subject, limit);
  else selector.insertBefore(subject, limit);
}

// When an ancestor stays behind, its nested rules still have subjects
// inside the copy. Resolve their parent reference before dropping it.
function liftChildren(rule: postcss.Rule) {
  for (const child of [...rule.nodes]) {
    if (child.type !== "rule") continue;
    const parent = selectorParser().astSync(`:is(${rule.selector})`).first.first;
    const selectors = selectorParser().astSync(child.selector);
    for (const selector of selectors.nodes) {
      let explicit = false;
      selector.walkNesting(ref => { explicit = true; ref.replaceWith(parent.clone()); });
      if (!explicit) {
        if (selector.first.type !== "combinator") selector.prepend(selectorParser.combinator({ value: " " }));
        selector.prepend(parent.clone());
      }
    }
    child.selector = selectors.toString();
    rule.before(child.remove());
  }
}

/** Keep direct layer rules editable and narrow shared class and tag rules to
 * this copy. The scope uses ordinary selectors so a later duplicate can remap
 * it just like any other rule. */
export function designTransferStyles(original: Element, ids: ReadonlyMap<string, string>) {
  const nodes = [original];
  for (const node of nodes) {
    for (const child of node.childNodes) if ("tagName" in child) nodes.push(child);
  }
  const ancestors: Element[] = [];
  for (let node = original.parentNode; node && "tagName" in node; node = node.parentNode) ancestors.push(node);
  const rootId = ids.values().next().value;
  if (!rootId) throw new Error("Missing copied layer identity.");
  const scope = `[data-oid="${rootId.replace(/["\\<]/g, ch => ch === "<" ? "\\3c " : "\\" + ch)}"]`;
  const rootOnly = selectorParser().astSync(`:where(${scope})`).first.first;
  const previousRoots = new Set([original, ...ancestors].map(node => attribute(node, "data-oid")));
  const within = selectorParser().astSync(`:where(${scope}, ${scope} *)`).first.first;

  // Transfers with a runtime measurement also carry inline overrides. These
  // low-specificity defaults cover source-only paste without winning over them.
  const defaults = postcss.rule({ selector: `:where(${scope})` });
  for (const parent of [...ancestors].reverse()) {
    const style = attribute(parent, "style");
    if (!style) continue;
    const parsed = postcss.parse("a{" + style + "}").first;
    if (parsed?.type === "rule") inherit(defaults, parsed);
  }

  function css(text: string) {
    const sheet = postcss.parse(text);
    const rules: postcss.Rule[] = [];
    sheet.walkRules(rule => { rules.push(rule); });
    for (const rule of rules) {
      if (rule.parent?.type === "atrule" && rule.parent.name.endsWith("keyframes")) continue;
      let selectors: selectorParser.Root;
      try { selectors = selectorParser().astSync(rule.selector); } catch { rule.remove(); continue; }
      const fallback = postcss.rule({ selector: `:where(${scope})` });
      let matchesParent = false;
      for (const selector of [...selectors.nodes]) {
        for (const part of [...selector.nodes]) {
          const id = scopeRoot(part);
          if (id && previousRoots.has(id)) part.remove();
        }
        const removed: string[] = [];
        let direct = false;
        while (selector.nodes.length && !direct) {
          const split = selector.nodes.findIndex(part => part.type === "combinator");
          const head = split < 0 ? selector.nodes : selector.nodes.slice(0, split);
          if (!head.length) break;
          const parent = ancestors.findIndex(element => head.every(part => matches(part, element)));
          if (parent < 0) break;
          if (split < 0) {
            matchesParent = true;
            inherit(fallback, rule);
          }
          if (split < 0 && nodes.some(node => head.every(part => matches(part, node)))) break;
          if (split < 0 || !/^( |>)$/.test(selector.nodes[split]!.value ?? "")) {
            selector.remove();
            break;
          }
          // A direct child of the immediate parent can only be the root
          // itself. A descendant selector can reach any layer in the copy.
          direct = parent === 0 && selector.nodes[split]!.value === ">";
          removed.push(head.join(""));
          for (const part of selector.nodes.slice(0, split + 1)) part.remove();
        }
        if (!selector.parent) continue;
        const named = selector.nodes.filter(part => part.type === "attribute" &&
          part.attribute === "data-oid" && part.operator === "=");
        if (named.some(part => !ids.has(part.value ?? "")) || selector.nodes.some(part =>
          ["class", "tag", "id"].includes(part.type) && !nodes.some(node => matches(part, node)))) {
          selector.remove();
          continue;
        }
        // Only the root changes siblings. Keep each positional test live for
        // descendants and keep its specificity when fixing the root's result.
        selector.walkPseudos(part => {
          const matched = positionMatch(part, original);
          if (matched === undefined) return;
          if (matched) part.replaceWith(selectorParser().astSync(`:is(${scope}, ${part})`).first.first);
          else part.parent!.insertAfter(part, selectorParser().astSync(`:not(:where(${scope}))`).first.first);
        });
        if (rule.parent?.type === "rule") continue;
        // Keep direct rules in the form the editor can change and remove.
        const exact = named.length === 1 && selector.nodes.length === 1;
        if (exact && direct && named[0]!.value !== attribute(original, "data-oid")) {
          selector.remove();
          continue;
        }
        if (exact || (!removed.length && named.length &&
          !selector.nodes.some(part => part.type === "combinator" && /[+~]/.test(part.value)))) continue;
        let last = selector.nodes.length - 1;
        while (last >= 0 && selector.nodes[last]!.type !== "combinator") last--;
        // :where(*) always matches and adds no specificity. The other
        // branch of :is keeps the exact weight of the removed compound.
        for (const compound of removed)
          constrain(selector, last + 1, selectorParser().astSync(`:is(:where(*), ${compound})`).first.first);
        if (direct) constrain(selector, 0, rootOnly.clone());
        else constrain(selector, last + 1, within.clone());
      }
      // Keep the original media query and cascade position.
      if (fallback.nodes.length) rule.before(fallback);
      if (!selectors.nodes.length) {
        if (matchesParent) liftChildren(rule);
        rule.remove();
      } else rule.selector = selectors.toString();
    }
    sheet.walkAtRules(at => { if (at.nodes?.length === 0) at.remove(); });
    return remapDesignSelectors(sheet.toString(), ids, false);
  }
  return { css, defaults: defaults.nodes.length ? defaults.toString().replace(/</g, "\\3c ") : "" };
}
