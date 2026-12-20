import type { Page } from "playwright-core";
import { DESIGN_RUNTIME_STYLE_PROPERTIES, type DesignInspectionTarget } from "@zeros/protocol/cloud-design";

export async function inspectDesignStyles(page: Page, target: DesignInspectionTarget) {
  const id = target.nodeId;
  if (id && target.state !== "normal") {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const selector = await page.evaluate(id => '[data-oid="' + CSS.escape(id) + '"]', id);
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    if (!nodeId) throw new Error("Layer unavailable.");
    await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: target.state === "focus"
      ? ["focus", "focus-visible"] : target.state === "active" ? ["hover", "active"] : ["hover"] });
  }
  return page.evaluate(async ({ id, fields }) => {
    await document.fonts.ready;
    const node = id ? document.querySelector<HTMLElement>('[data-oid="' + CSS.escape(id) + '"]') : document.documentElement;
    if (!node) throw new Error("Layer unavailable.");
    const issues: string[] = [];
    const missing = document.querySelectorAll("img:not([alt])").length;
    if (missing) issues.push(missing + " images missing alt text");
    if (document.documentElement.scrollWidth > innerWidth + 1) issues.push("Content exceeds frame width");
    const names = new Set<string>();
    for (const item of Array.from(document.querySelectorAll("[data-oid]"))) {
      const name = item.getAttribute("data-oid")!;
      if (names.has(name)) { issues.push("Duplicate layer IDs"); break; }
      names.add(name);
    }
    const computed = getComputedStyle(node);
    const properties: { source: string; property: string; authored: string; value: string }[] = [];
    const variables: { name: string; value: string }[] = [];
    const supported = new Set(fields.map(key => key.replace(/[A-Z]/g, c => "-" + c.toLowerCase())));
    let budget = 3000;
    const rules = {
      safe(text: string) { return text.length <= 256 && !/url\s*\(|[{};\\]/i.test(text); },
      add(style: CSSStyleDeclaration, source: string) {
        for (let i = 0; i < style.length && properties.length < 100; i++) {
          const property = style.item(i);
          if (!supported.has(property)) continue;
          const authored = style.getPropertyValue(property).trim(), value = computed.getPropertyValue(property).trim();
          if (rules.safe(authored) && rules.safe(value)) properties.push({ property, source: source.slice(0, 200), authored, value });
        }
      },
      visit(list: CSSRuleList, depth: number) {
        if (depth > 8) return;
        for (let i = 0; i < list.length && --budget >= 0 && properties.length < 100; i++) {
          const rule = list[i];
          if (rule instanceof CSSStyleRule) {
            if (node!.matches(rule.selectorText)) rules.add(rule.style, rule.selectorText);
          } else if (rule instanceof CSSMediaRule ? matchMedia(rule.conditionText).matches :
              rule instanceof CSSSupportsRule ? CSS.supports(rule.conditionText) : rule instanceof CSSLayerBlockRule) {
            rules.visit((rule as CSSGroupingRule).cssRules, depth + 1);
          }
        }
      },
    };
    rules.add(node.style, "Inline");
    for (const sheet of Array.from(document.styleSheets)) {
      if (budget <= 0) break;
      if (!sheet.disabled && sheet.ownerNode instanceof HTMLStyleElement && !sheet.ownerNode.hasAttribute("data-zeros-preview-reset")) rules.visit(sheet.cssRules, 0);
    }
    for (let i = 0; i < computed.length && variables.length < 128; i++) {
      const name = computed.item(i);
      if (!/^--[a-zA-Z0-9_-]{1,100}$/.test(name)) continue;
      const value = computed.getPropertyValue(name).trim();
      if (value && rules.safe(value)) variables.push({ name, value });
    }
    return { issues, properties, variables };
  }, { id, fields: DESIGN_RUNTIME_STYLE_PROPERTIES });
}
