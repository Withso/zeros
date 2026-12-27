import type { DefaultTreeAdapterTypes } from "parse5";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import { remapDesignSelectors } from "./html";

type Element = DefaultTreeAdapterTypes.Element;
const attribute = (element: Element, name: string) => element.attrs.find(attr => attr.name === name)?.value;
const inherited = /^(?:color|font(?:-.+)?|line-height|letter-spacing|word-spacing|text-align|text-transform|white-space|--.+)$/i;

function matches(part: selectorParser.Node, element: Element) {
  if (part.type === "attribute") {
    const value = attribute(element, part.attribute);
    return part.operator ? part.operator === "=" && value === part.value : value !== undefined;
  }
  if (part.type === "class") return attribute(element, "class")?.split(/\s+/).includes(part.value);
  if (part.type === "id") return attribute(element, "id") === part.value;
  if (part.type === "pseudo") return part.value === ":root" && element.tagName === "html";
  return part.type === "tag" && part.value === element.tagName;
}

function inherit(rule: postcss.Rule, from: postcss.Rule) {
  for (const decl of from.nodes) {
    if (decl.type === "decl" && inherited.test(decl.prop)) rule.append(decl.clone({ important: false }));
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
      for (const selector of [...selectors.nodes]) {
        // Peel off compounds belonging only to parents left behind.
        while (selector.nodes.length) {
          const split = selector.nodes.findIndex(part => part.type === "combinator");
          const head = split < 0 ? selector.nodes : selector.nodes.slice(0, split);
          if (!head.length || !ancestors.some(parent => head.every(part => matches(part, parent)))) break;
          if (split < 0) inherit(fallback, rule);
          if (nodes.some(node => head.every(part => matches(part, node)))) break;
          if (split < 0 || !/^( |>)$/.test(selector.nodes[split]!.value ?? "")) {
            selector.remove();
            break;
          }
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
        if (rule.parent?.type === "rule" || (named.length &&
          !selector.nodes.some(part => part.type === "combinator" && /[+~]/.test(part.value)))) continue;
        let last = selector.nodes.length - 1;
        while (last >= 0 && selector.nodes[last]!.type !== "combinator") last--;
        const subject = selector.nodes[last + 1]!;
        if (subject.type === "tag" || subject.type === "universal") selector.insertAfter(subject, within.clone());
        else selector.insertBefore(subject, within.clone());
      }
      // Keep the original media query and cascade position.
      if (fallback.nodes.length) rule.before(fallback);
      if (!selectors.nodes.length) rule.remove();
      else rule.selector = selectors.toString();
    }
    sheet.walkAtRules(at => { if (at.nodes?.length === 0) at.remove(); });
    return remapDesignSelectors(sheet.toString(), ids, false);
  }
  return { css, defaults: defaults.nodes.length ? defaults.toString().replace(/</g, "\\3c ") : "" };
}
