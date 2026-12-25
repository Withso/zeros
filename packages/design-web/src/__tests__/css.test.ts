import { describe, expect, it, vi } from "vitest";
import postcss from "postcss";

import {
  DesignStyleAmbiguityError,
  mutateDesignKeyframes,
  mutateDesignTokenDeclaration,
  mutateDesignCssRuleDeclaration,
  mutateDesignNodeStyles,
  readDesignKeyframes,
  readDesignStyleProvenance,
  validateDesignCssValue,
  type DesignKeyframeInput,
} from "../css";
import { createDesignWebDocumentState } from "../revision";
import { FRAME_CSS, FRAME_HTML, webState } from "./fixtures";

describe("CSS provenance and mutation", () => {
  it.each(['[data-oid="card"]:hover', '.featured[data-oid="card"]:hover', '[data-oid="card"]:hover.featured'])(
    "edits the default radius without removing the state-only corner in %s", selector => {
    const hover = selector + ' { border-bottom-right-radius: 24px; }';
    const html = '<style>[data-oid="card"] { border-radius: 8px; }' + hover + '</style><main data-oid="card"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", scope: "auto", styles: {
      "border-bottom-right-radius": null, "border-radius": "12px",
    } });
    expect(result.files["index.html"]).toContain(hover);
    expect(result.files["index.html"]).toContain("border-radius: 12px");
  });

  it.each(['[data-oid="card"]:not(:hover)', '.container:hover [data-oid="card"]',
    '[data-oid="card"]:hover, .featured[data-oid="card"]'])("keeps the ambiguity guard for %s", selector => {
    const html = '<style>' + selector + ' { border-bottom-right-radius: 24px; }</style><main data-oid="card"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    expect(() => mutateDesignNodeStyles(state, { nodeId: "card", scope: "auto", styles: {
      "border-bottom-right-radius": null, "border-radius": "12px",
    } })).toThrow(DesignStyleAmbiguityError);
  });

  it.each([true, false])("refuses an inline shorthand that would mask a hover corner in either property order (%s)", shorthandFirst => {
    const html = '<style>.featured[data-oid="card"] { border-radius: 8px; }' +
      '.featured[data-oid="card"]:hover { border-bottom-right-radius: 24px; }</style><main class="featured" data-oid="card"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    const styles = shorthandFirst ? { "border-radius": "12px", "border-bottom-right-radius": null } :
      { "border-bottom-right-radius": null, "border-radius": "12px" };
    expect(() => mutateDesignNodeStyles(state, { nodeId: "card", scope: "auto", styles })).toThrow(DesignStyleAmbiguityError);
    expect(state.files["index.html"]).toBe(html);
  });

  it("permits a normal inline radius when the hover corner is important", () => {
    const hover = '.featured[data-oid="card"]:hover { border-bottom-right-radius: 24px !important; }';
    const html = '<style>' + hover + '</style><main class="featured" data-oid="card"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", scope: "auto", styles: {
      "border-bottom-right-radius": null, "border-radius": "12px",
    } });
    expect(result.files["index.html"]).toContain(hover);
    expect(result.files["index.html"]).toMatch(/style="[^"]*border-radius:\s*12px/);
  });

  it.each([
    ["font-family", '"', "&quot;Open Sans&quot;, sans-serif", '"Inter Tight", sans-serif', "&quot;Inter Tight&quot;, sans-serif"],
    ["font-family", "'", "&#39;Open Sans&#39;, serif", "'Inter Tight', serif", "&#39;Inter Tight&#39;, serif"],
    ["font-family", '"', "&#x22;A&#59; B&#x22;", '"C; D", serif', "&quot;C; D&quot;, serif"],
    ["grid-template-areas", '"', "&quot;a b&quot; &quot;c d&quot;", '"a a" "c d"', "&quot;a a&quot; &quot;c d&quot;"],
  ])("replaces and removes a quoted inline %s in a %s attribute without leaving a part of it", (property, quote, before, value, written) => {
    const html = (styles: string) => `<main data-oid="card" style=${quote}padding:8px; ${styles}color:red${quote}></main>`;
    const state = (source: string) => createDesignWebDocumentState({ documentId: "quotes", entryFile: "index.html", files: { "index.html": source } });
    const set = (source: string, next: string | null) => mutateDesignNodeStyles(state(source), { nodeId: "card", styles: { [property]: next } }).files["index.html"]!;
    const source = html(`${property}: ${before}; `);
    expect(readDesignStyleProvenance(state(source), { nodeId: "card", property }).candidates.map((declaration) => declaration.value))
      .toEqual([before.replace(/&(?:quot|#x22);/g, '"').replace(/&#39;/g, "'").replace("&#59;", ";")]);

    const changed = set(source, value);
    expect(changed).toBe(html(`${property}: ${written}; `));
    expect(set(changed, null).replace(/;\s+/g, ";")).toBe(html("").replace(/;\s+/g, ";"));
  });

  it("adds a style after a quoted one that ends the attribute", () => {
    const html = '<main data-oid="card" style="font-family: &quot;Open Sans&quot;"></main>';
    const state = createDesignWebDocumentState({ documentId: "quotes", entryFile: "index.html", files: { "index.html": html } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", styles: { color: "red" } });
    expect(result.files["index.html"]).toBe('<main data-oid="card" style="font-family: &quot;Open Sans&quot;; color:red;"></main>');
  });

  it("clears an inline corner without changing CSS owned by another frame", () => {
    const html = '<main data-oid="card" style="border-bottom-right-radius:16px"></main>';
    const other = '<link rel="stylesheet" href="cards.css"><main data-oid="card"></main>';
    const css = '[data-oid="card"] { border-radius: 6px; border-bottom-right-radius: 24px; }';
    const state = createDesignWebDocumentState({ documentId: "a", entryFile: "a.html",
      files: { "a.html": html, "b.html": other, "cards.css": css } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } });
    expect(result.files["cards.css"]).toBe(css);
    expect(result.files["b.html"]).toBe(other);
    expect(result.files["a.html"]).not.toContain("16px");
    expect(result.files["a.html"]).toMatch(/border-radius:\s*12px/);
  });

  it.each(["", 'style="border-radius:3px"'])("uses a winning frame-local radius over competing linked and embedded defaults (%s)", inline => {
    const css = '[data-oid="card"] { border-radius:8px; }';
    const html = '<style>[data-oid="card"] { border-radius:4px; }</style><link rel="stylesheet" href="cards.css">' +
      '<main data-oid="card" ' + inline + '></main>';
    const state = createDesignWebDocumentState({ documentId: "a", entryFile: "a.html", files: { "a.html": html, "cards.css": css } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } });
    expect(result.files["cards.css"]).toBe(css);
    expect(result.decisions.find(d => d.property === "border-radius")?.appliedScope).toBe("inline");
    expect(result.files["a.html"]).toMatch(/style="[^"]*border-radius:\s*12px/);
  });

  it("refuses a normal inline edit when a linked important shorthand wins", () => {
    const html = '<link rel="stylesheet" href="cards.css"><main data-oid="card" style="border-radius:3px"></main>';
    const state = createDesignWebDocumentState({ documentId: "a", entryFile: "a.html",
      files: { "a.html": html, "cards.css": '[data-oid="card"] {border-radius:8px!important}' } });
    expect(() => mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } }))
      .toThrow(DesignStyleAmbiguityError);
  });

  it("clears an inline corner when a later shorthand wins over the retained embedded corner", () => {
    const html = '<style>[data-oid="card"] { border-bottom-right-radius:24px; border-radius:8px; }</style>' +
      '<main data-oid="card" style="border-bottom-right-radius:16px"></main>';
    const state = createDesignWebDocumentState({ documentId: "a", entryFile: "a.html", files: { "a.html": html } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } });
    expect(result.files["a.html"]).toBe(html.replace("8px", "12px").replace(' style="border-bottom-right-radius:16px"', ""));
  });

  it.each([false, true])("preserves linked corner rules when authoring the default radius (shared=%s)", shared => {
    const css = '[data-oid="card"] { border-bottom-right-radius:24px; }';
    const html = '<link rel="stylesheet" href="../cards.css"><main data-oid="card"></main>';
    const state = createDesignWebDocumentState({ documentId: "a", entryFile: "pages/a.html",
      files: { "pages/a.html": html, ...(shared ? { "pages/b.html": html } : {}), "cards.css": css } });
    expect(() => mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } }))
      .toThrow(DesignStyleAmbiguityError);
    expect(state.files["cards.css"]).toBe(css);
  });

  it.each(["", ":hover"])("updates an existing inline radius while retaining already-overridden corners (%s)", pseudo => {
    const rule = '.featured[data-oid="card"]' + pseudo + ' { border-bottom-right-radius:24px; }';
    const html = '<style>' + rule + '</style><main class="featured" data-oid="card" style="border-radius:8px;border-bottom-right-radius:16px"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } });
    expect(result.files["index.html"]).toContain(rule);
    expect(result.files["index.html"]).not.toContain("16px");
    expect(result.files["index.html"]).toMatch(/border-radius:\s*12px/);
  });

  it("refuses an important stylesheet corner that would override the new normal inline radius", () => {
    const html = '<style>.featured[data-oid="card"] {border-bottom-right-radius:24px!important}</style>' +
      '<main class="featured" data-oid="card" style="border-radius:8px;border-bottom-right-radius:16px"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    expect(() => mutateDesignNodeStyles(state, { nodeId: "card", styles: { "border-bottom-right-radius": null, "border-radius": "12px" } }))
      .toThrow(DesignStyleAmbiguityError);
  });

  it("leaves an empty inline style attribute intact when all radius edits belong to CSS", () => {
    const html = '<style>[data-oid="card"] { border-radius: 8px; }</style><main style="" data-oid="card"></main>';
    const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
    const result = mutateDesignNodeStyles(state, { nodeId: "card", scope: "auto", styles: {
      "border-bottom-right-radius": null, "border-radius": "12px",
    } });
    expect(result.files["index.html"]).toBe(html.replace("8px", "12px"));
    expect(result.decisions.map(edit => edit.property)).toEqual(["border-radius"]);
  });

  it.each(["", '[data-oid="card"] { border-bottom-right-radius: 4px; }'])(
    "refuses a uniform radius when a more-specific base corner still wins (%s)", editable => {
      const html = '<style>[data-oid="card"] { border-radius: 8px; }' + editable +
        '.featured[data-oid="card"] { border-bottom-right-radius: 24px; }</style><main class="featured" data-oid="card"></main>';
      const state = createDesignWebDocumentState({ documentId: "radius", entryFile: "index.html", files: { "index.html": html } });
      expect(() => mutateDesignNodeStyles(state, { nodeId: "card", scope: "auto", styles: {
        "border-bottom-right-radius": null, "border-radius": "12px",
      } })).toThrow(DesignStyleAmbiguityError);
      expect(state.files["index.html"]).toBe(html);
    },
  );

  it.each(["</style>", "</StYlE >", "</STYLE\t>"])("refuses HTML raw-text termination in embedded CSS: %s", delimiter => {
    const html = '<html><head><style>[data-oid="card"] { --label:"safe"; }</style></head><body><div data-oid="card"></div></body></html>';
    const state = createDesignWebDocumentState({ documentId: "css-boundary", entryFile: "index.html", files: { "index.html": html } });
    expect(() => mutateDesignNodeStyles(state, { nodeId: "card", scope: "rule", styles: { "--label": `"${delimiter}<div>injected</div>"` } })).toThrow(/style|HTML/i);
    expect(state.files["index.html"]).toBe(html);
  });

  it("takes the explicit inline path without enumerating unrelated stylesheet rules", () => {
    const state = createDesignWebDocumentState({
      documentId: "inline-fast-path", entryFile: "index.html",
      files: { "index.html": FRAME_HTML, "styles.css": FRAME_CSS, "unrelated.css": "/* unrelated-sheet-marker */ .other { color: red; }" },
    });
    const parse = vi.spyOn(postcss, "parse");
    try {
      expect(mutateDesignNodeStyles(state, { nodeId: "card", scope: "inline", styles: { color: "blue" } }).decisions[0]?.appliedScope).toBe("inline");
      expect(parse.mock.calls.some(([source]) => String(source).includes("unrelated-sheet-marker"))).toBe(false);
    } finally { parse.mockRestore(); }
  });

  it("removes the style attribute when its last declaration is cleared", () => {
    const html = '<html><body><span class="badge" style="opacity:0.8;" data-oid="badge">New</span><p style="color: red; opacity:0.5" data-oid="text"></p></body></html>';
    const state = createDesignWebDocumentState({ documentId: "inline-clear", entryFile: "index.html", files: { "index.html": html } });
    const cleared = mutateDesignNodeStyles(state, { nodeId: "badge", scope: "inline", styles: { opacity: null } });
    expect(cleared.files["index.html"]).toContain('<span class="badge" data-oid="badge">New</span>');
    const kept = mutateDesignNodeStyles(state, { nodeId: "text", scope: "inline", styles: { opacity: null } });
    expect(kept.files["index.html"]).toContain('<p style="color: red;" data-oid="text">');
  });
  it.each(["inline", "auto", "rule"] as const)(
    "validates %s styles against the containing page frame",
    (scope) => {
      const html =
        '<html><head><style>[data-oid="card"] { background-image:none; }</style></head><body><div data-oid="card"></div></body></html>';
      const state = createDesignWebDocumentState({
        documentId: "page-styles",
        entryFile: "page-1/home.html",
        files: { "page-1/home.html": html },
      });
      const changed = mutateDesignNodeStyles(state, {
        nodeId: "card",
        scope,
        styles: { "background-image": "url(../assets/hero.png)" },
      });
      expect(changed.files[state.entryFile]).toContain(
        "url(../assets/hero.png)",
      );
      expect(() =>
        mutateDesignNodeStyles(state, {
          nodeId: "card",
          scope,
          styles: { "background-image": "url(../../outside.png)" },
        }),
      ).toThrow(/inside|URL/i);
    },
  );

  it("validates linked-rule values against the stylesheet rather than the frame", () => {
    const html =
      '<html><head><link rel="stylesheet" href="../styles/deep/theme.css"></head><body><div data-oid="card"></div></body></html>';
    const css = '[data-oid="card"] { background-image:none; }';
    const state = createDesignWebDocumentState({
      documentId: "linked-page-styles",
      entryFile: "page-1/home.html",
      files: { "page-1/home.html": html, "styles/deep/theme.css": css },
    });
    const changed = mutateDesignNodeStyles(state, {
      nodeId: "card",
      scope: "rule",
      styles: { "background-image": "url(../../assets/hero.png)" },
    });
    expect(changed.files["styles/deep/theme.css"]).toContain(
      "url(../../assets/hero.png)",
    );
    expect(changed.files[state.entryFile]).toBe(html);
    const rootStyles = createDesignWebDocumentState({
      documentId: "root-styles",
      entryFile: "page-1/home.html",
      files: {
        "page-1/home.html": html.replace(
          "../styles/deep/theme.css",
          "../tokens.css",
        ),
        "tokens.css": css,
      },
    });
    expect(() =>
      mutateDesignNodeStyles(rootStyles, {
        nodeId: "card",
        scope: "rule",
        styles: { "background-image": "url(../assets/hero.png)" },
      }),
    ).toThrow(/inside|URL/i);
  });

  it("validates parameter declarations, tokens and keyframes at their authored source", () => {
    const value = "url(../assets/hero.png)";
    expect(
      mutateDesignCssRuleDeclaration(
        ".hero { background-image:none; }",
        ".hero",
        "background-image",
        value,
        "page-1/styles.css",
      ),
    ).toContain(value);
    expect(
      mutateDesignTokenDeclaration(
        ":root {}",
        "--image",
        null,
        value,
        "page-1/tokens.css",
      ),
    ).toContain(value);
    const keyframes: DesignKeyframeInput[] = [
      { offset: 0, styles: { "background-image": value } },
      { offset: 100, styles: { opacity: "1" } },
    ];
    expect(
      mutateDesignKeyframes(
        "",
        { name: "hero", keyframes },
        "page-1/styles.css",
      ),
    ).toContain(value);
    expect(() =>
      mutateDesignKeyframes("", { name: "hero", keyframes }, "styles.css"),
    ).toThrow(/inside|URL/i);
  });

  it("validates parent references relative to the containing stylesheet", () => {
    expect(validateDesignCssValue("background-image", "url(../assets/a.png)", "page-1/styles.css")).toBe("url(../assets/a.png)");
    expect(() => validateDesignCssValue("background-image", "url(../../outside.png)", "page-1/styles.css")).toThrow();
    expect(() => validateDesignCssValue("background-image", "url(../assets/a.png)")).toThrow();
  });

  it("checks URLs spelled with CSS escapes or as image-set strings", () => {
    expect(() => validateDesignCssValue("background-image", "\\75 rl(https://example.com/a.png)")).toThrow();
    expect(() => validateDesignCssValue("background-image", "\\000075\\72\\6c(https://example.com/a.png)")).toThrow();
    expect(() => validateDesignCssValue("background-image", 'image-set("https://example.com/a.png" 1x)')).toThrow();
    expect(validateDesignCssValue("background-image", 'image-set("assets/a.png" 1x)', "styles.css")).toBe('image-set("assets/a.png" 1x)');
    expect(validateDesignCssValue("content", '"\\201C"')).toBe('"\\201C"');
    expect(() => validateDesignCssValue("animation-name", "\\65 xpression(alert(1))")).toThrow();
  });
  it("keeps automatic body edits local when frames share a stylesheet", () => {
    const html =
      '<html><head><link rel="stylesheet" href="shared.css"></head><body><div data-oid="child">Keep</div></body></html>';
    const css = "body { display:block; overflow:visible; }";
    const state = createDesignWebDocumentState({
      documentId: "frame-a",
      entryFile: "a.html",
      files: { "a.html": html, "b.html": html, "shared.css": css },
    });
    const input = {
      nodeId: "::zeros-document-body",
      styles: { display: "grid", overflow: "hidden" },
    };
    const changed = mutateDesignNodeStyles(state, { ...input, scope: "auto" });
    expect(changed.files["shared.css"]).toBe(css);
    expect(changed.files["b.html"]).toBe(html);
    expect(changed.files["a.html"]).toBe(
      html.replace("<body>", '<body style="display:grid; overflow:hidden;">'),
    );

    const explicit = mutateDesignNodeStyles(state, { ...input, scope: "rule" });
    expect(explicit.files["shared.css"]).toBe(
      "body { display:grid; overflow:hidden; }",
    );
    expect(explicit.files["a.html"]).toBe(html);
    expect(explicit.files["b.html"]).toBe(html);
  });

  it("edits the canvas body without changing the authored frame or its descendants", () => {
    const content =
      '<main data-oid="red" style="height:64px;background:red"><div data-oid="child"></div></main>';
    const html = `<!doctype html><html><head><style>body { display:block; } main { display:block; }</style></head><body>${content}</body></html>`;
    const state = createDesignWebDocumentState({
      documentId: "body-isolation",
      entryFile: "index.html",
      files: { "index.html": html },
    });
    const changed = mutateDesignNodeStyles(state, {
      nodeId: "::zeros-document-body",
      styles: { display: "grid", overflow: "hidden" },
    });
    expect(changed.files["index.html"]).toContain(content);
    expect(changed.files["index.html"]).toContain("body { display:grid; }");
    expect(changed.files["index.html"]).toContain(
      '<body style="overflow:hidden;">',
    );
    expect(changed.files["index.html"]).toContain("main { display:block; }");
  });
  it.each(["parent", "child"])(
    "keeps %s layout and appearance overrides local with shared selectors",
    (nodeId) => {
      const html =
        '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><div data-oid="parent" class="frame"><div data-oid="child" class="frame"></div></div></body></html>';
      const css =
        '.frame { display:block; opacity:1; overflow:visible; background:white; } [data-oid="parent"] .frame { rotate:0deg; }';
      const state = createDesignWebDocumentState({
        documentId: "frame-isolation",
        entryFile: "index.html",
        files: { "index.html": html, "styles.css": css },
      });
      const changed = mutateDesignNodeStyles(state, {
        nodeId,
        scope: "auto",
        styles: {
          display: "grid",
          opacity: "0.7",
          overflow: "hidden",
          background: "red",
          rotate: "90deg",
        },
      });
      expect(changed.files["styles.css"]).toBe(css);
      expect(
        changed.decisions.every(
          (decision) => decision.appliedScope === "inline",
        ),
      ).toBe(true);
      const otherId = nodeId === "parent" ? "child" : "parent";
      expect(changed.files["index.html"]).toContain(
        `<div data-oid="${otherId}" class="frame">`,
      );
      expect(changed.files["index.html"]).toContain(
        `<div data-oid="${nodeId}" class="frame" style="display:grid; opacity:0.7; overflow:hidden; background:red; rotate:90deg;">`,
      );
    },
  );

  it.each([
    ':root[data-zd-theme="dark"]',
    "[data-zd-theme='dark']",
    ":root[data-zd-theme='dark']",
  ])("updates the existing %s token theme rule in place", (selector) => {
    const source = `${selector} {\n  --accent: navy;\n}\n`;

    expect(
      mutateDesignTokenDeclaration(source, "--accent", "dark", "orchid"),
    ).toBe(`${selector} {\n  --accent: orchid;\n}\n`);
  });

  it("creates and surgically replaces persisted keyframes", () => {
    const created = mutateDesignKeyframes(":root { --accent: red; }\n", {
      name: "card-enter",
      keyframes: [
        { offset: 0, styles: { opacity: "0", transform: "translateY(8px)" } },
        { offset: 100, styles: { opacity: "1", transform: "translateY(0)" } },
      ],
    });
    expect(created).toContain("@keyframes card-enter");
    expect(created).toContain("0% { opacity: 0; transform: translateY(8px); }");

    const replaced = mutateDesignKeyframes(created, {
      name: "card-enter",
      keyframes: [
        { offset: 0, styles: { opacity: "0.2" } },
        { offset: 100, styles: { opacity: "1" } },
      ],
    });
    expect(replaced.match(/@keyframes card-enter/g)).toHaveLength(1);
    expect(replaced).not.toContain("translateY(8px)");
  });

  it("projects authored keyframes into stable timeline tracks", () => {
    expect(
      readDesignKeyframes({
        "a.css": `
@keyframes card-enter {
  from { opacity: 0; transform: translateY(8px); }
  50%, 75% { opacity: .6; }
  to { opacity: 1; transform: translateY(0); }
}`,
        "b.css": "@keyframes pulse { 0% { scale: .9 } 100% { scale: 1 } }",
        "index.html": "<main />",
      }),
    ).toEqual([
      {
        file: "a.css",
        name: "card-enter",
        keyframes: [
          {
            offset: 0,
            styles: { opacity: "0", transform: "translateY(8px)" },
          },
          { offset: 50, styles: { opacity: ".6" } },
          { offset: 75, styles: { opacity: ".6" } },
          {
            offset: 100,
            styles: { opacity: "1", transform: "translateY(0)" },
          },
        ],
      },
      {
        file: "b.css",
        name: "pulse",
        keyframes: [
          { offset: 0, styles: { scale: ".9" } },
          { offset: 100, styles: { scale: "1" } },
        ],
      },
    ]);
  });

  it("projects keyframes from HTML style blocks without losing neighboring valid styles", () => {
    const html = `<!doctype html><html><head>
      <!-- <style>@keyframes comment { from { opacity: 0 } to { opacity: 1 } }</style> -->
      <style>.broken {</style>
      <style media="screen">
        @keyframes wash {
          0%, 100% { background-position: 0% 50%; --Accent: warm; }
          50% { background-position: 100% 50%; --Accent: cool; }
        }
      </style>
    </head><body><main></main><style>
      @media (prefers-reduced-motion: no-preference) {
        @keyframes reveal { from { opacity: 0 } to { opacity: 1 } }
      }
    </style></body></html>`;
    expect(readDesignKeyframes({ "page/home.html": html })).toEqual([
      {
        file: "page/home.html",
        name: "wash",
        keyframes: [
          { offset: 0, styles: { "background-position": "0% 50%", "--Accent": "warm" } },
          { offset: 50, styles: { "background-position": "100% 50%", "--Accent": "cool" } },
          { offset: 100, styles: { "background-position": "0% 50%", "--Accent": "warm" } },
        ],
      },
      {
        file: "page/home.html",
        name: "reveal",
        keyframes: [
          { offset: 0, styles: { opacity: "0" } },
          { offset: 100, styles: { opacity: "1" } },
        ],
      },
    ]);
  });

  it("replaces an inline keyframe block without rewriting its HTML or neighboring CSS", () => {
    const before = '<!doctype html><html><head><style>body { margin: 0 }</style>\n<style media="screen">/* keep */\n@media (min-width: 1px) {\n';
    const original = "@keyframes wash { from { opacity: .6 } to { opacity: 1 } }";
    const after = '\n}\nmain { color: navy }\n</style></head><body><main data-oid="root">Keep &amp; preserve</main></body></html>';
    const keyframes = [
      { offset: 0, styles: { "background-image": "url(../assets/start.png)" } },
      { offset: 100, styles: { "background-image": "url(../assets/end.png)" } },
    ];
    const changed = mutateDesignKeyframes(
      `${before}${original}${after}`,
      { name: "wash", keyframes },
      "page/home.html",
    );
    expect(changed.startsWith(before)).toBe(true);
    expect(changed.endsWith(after)).toBe(true);
    expect(changed.match(/@keyframes wash/g)).toHaveLength(1);
    expect(readDesignKeyframes({ "page/home.html": changed })).toEqual([
      { file: "page/home.html", name: "wash", keyframes },
    ]);
  });

  it("refuses duplicate inline keyframe names and never appends raw CSS to HTML", () => {
    const block = "@keyframes wash { from { opacity: 0 } to { opacity: 1 } }";
    const input = {
      name: "wash",
      keyframes: [
        { offset: 0, styles: { opacity: ".5" } },
        { offset: 100, styles: { opacity: "1" } },
      ],
    };
    expect(() => mutateDesignKeyframes(
      `<html><head><style>${block}</style><style>${block}</style></head></html>`,
      input,
      "home.html",
    )).toThrow(/ambiguous/i);
    expect(() => mutateDesignKeyframes(
      "<html><head><style>body { margin: 0 }</style></head></html>",
      input,
      "home.html",
    )).toThrow(/not found/i);
  });

  it("refuses keyframe values that close the containing HTML style block", () => {
    expect(() => mutateDesignKeyframes(
      '<html><head><style>@keyframes wash { from { opacity: 0 } to { opacity: 1 } }</style></head></html>',
      {
        name: "wash",
        keyframes: [
          { offset: 0, styles: { content: '"</style><div>injected</div>"' } },
          { offset: 100, styles: { content: '"safe"' } },
        ],
      },
      "home.html",
    )).toThrow(/close.*style/i);
  });

  it("identifies one exact authored rule without calling it computed", () => {
    const provenance = readDesignStyleProvenance(webState(), {
      nodeId: "card",
      property: "color",
      computedValue: "rgb(255, 0, 0)",
    });
    expect(provenance).toMatchObject({
      origin: "stylesheet",
      confidence: "exact",
      winner: {
        file: "styles.css",
        selector: '[data-oid="card"]',
        value: "red",
      },
    });
  });

  it("edits the one authored rule while preserving unrelated bytes", () => {
    const state = webState();
    const mutation = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { color: "rebeccapurple" },
    });
    expect(mutation.files["index.html"]).toBe(FRAME_HTML);
    expect(mutation.files["styles.css"]).toBe(
      FRAME_CSS.replace("color: red", "color: rebeccapurple"),
    );
    expect(mutation.decisions).toEqual([
      expect.objectContaining({
        appliedScope: "rule",
        reason: "single-authored-rule",
        file: "styles.css",
      }),
    ]);
  });

  it("reports ambiguity and uses an honest local override only in auto scope", () => {
    const css = `${FRAME_CSS}\n[data-oid="card"] { color: blue; }\n`;
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": FRAME_HTML, "styles.css": css },
    });
    const provenance = readDesignStyleProvenance(state, {
      nodeId: "card",
      property: "color",
      computedValue: "rgb(0, 0, 255)",
    });
    expect(provenance).toMatchObject({
      origin: "ambiguous",
      confidence: "ambiguous",
    });
    const automatic = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { color: "green" },
      scope: "auto",
    });
    expect(automatic.files["styles.css"]).toBe(css);
    expect(automatic.files["index.html"]).toContain('style="color:green;"');
    expect(automatic.decisions[0]?.reason).toBe(
      "inline-fallback-ambiguous-rule",
    );
    expect(() =>
      mutateDesignNodeStyles(state, {
        nodeId: "card",
        styles: { color: "green" },
        scope: "rule",
      }),
    ).toThrow(DesignStyleAmbiguityError);
  });

  it("does not mistake CSSOM enumeration order for the cascade winner", () => {
    const css = `${FRAME_CSS}\n[data-oid="card"] { color: blue; }\n`;
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": FRAME_HTML, "styles.css": css },
    });
    const provenance = readDesignStyleProvenance(state, {
      nodeId: "card",
      property: "color",
      computedValue: "rgb(0, 0, 255)",
      matched: [
        {
          property: "color",
          value: "red",
          selector: '[data-oid="card"]',
          sourceFile: "styles.css",
          important: false,
          inherited: false,
          active: true,
        },
        {
          property: "color",
          value: "blue",
          selector: '[data-oid="card"]',
          sourceFile: "styles.css",
          important: false,
          inherited: false,
          active: true,
        },
      ],
    });
    expect(provenance).toMatchObject({
      winner: null,
      origin: "ambiguous",
      confidence: "ambiguous",
    });
  });

  it("does not infer a conditional rule as the base winner or edit it automatically", () => {
    const css =
      '@media (min-width: 900px) { [data-oid="card"] { color: red; } }';
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": FRAME_HTML, "styles.css": css },
    });
    expect(
      readDesignStyleProvenance(state, {
        nodeId: "card",
        property: "color",
      }),
    ).toMatchObject({
      winner: null,
      origin: "ambiguous",
      confidence: "ambiguous",
    });

    const automatic = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { color: "blue" },
    });
    expect(automatic.files["styles.css"]).toBe(css);
    expect(automatic.files["index.html"]).toContain('style="color:blue;"');
    expect(automatic.decisions[0]?.reason).toBe(
      "inline-fallback-ambiguous-rule",
    );

    const explicit = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { color: "green" },
      scope: "rule",
    });
    expect(explicit.files["styles.css"]).toContain("color: green");
  });

  it("correlates browser-matched class and component style rules to source", () => {
    const componentHtml =
      '<!doctype html><html><head><style>zd-card { color: purple; }</style></head><body><article data-zid="surface">Card</article></body></html>';
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: {
        "index.html": FRAME_HTML.replace(
          '<article data-oid="card" class="card"><span data-oid="label">Hello</span></article>',
          '<zd-card data-oid="card" class="card"></zd-card>',
        ),
        "styles.css": ".card { padding: 8px; }",
        "components/card.html": componentHtml,
      },
      manifest: {
        schemaVersion: 1,
        parameters: [],
        variants: [],
        components: [
          {
            id: "card",
            name: "Card",
            file: "components/card.html",
            props: [],
            slots: [],
          },
        ],
      },
    });

    expect(
      readDesignStyleProvenance(state, {
        nodeId: "card",
        property: "padding",
        computedValue: "8px",
        matched: [
          {
            property: "padding",
            value: "8px",
            selector: ".card",
            sourceFile: "styles.css",
            inherited: false,
            active: true,
          },
        ],
      }),
    ).toMatchObject({
      winner: { file: "styles.css", selector: ".card" },
      origin: "stylesheet",
      confidence: "correlated",
    });
    const component = readDesignStyleProvenance(state, {
      nodeId: "card",
      property: "color",
      computedValue: "rgb(128, 0, 128)",
      matched: [
        {
          property: "color",
          value: "purple",
          selector: "zd-card",
          sourceFile: "card",
          inherited: false,
          active: true,
        },
      ],
    });
    expect(component).toMatchObject({
      winner: {
        origin: "component",
        file: "components/card.html",
        selector: "zd-card",
      },
      origin: "component",
      confidence: "correlated",
    });
    expect(
      componentHtml.slice(
        component.winner!.span.startOffset,
        component.winner!.span.endOffset,
      ),
    ).toContain("color: purple");
  });

  it("fails closed for unimplemented responsive contexts and a state the frame does not declare", () => {
    expect(() =>
      mutateDesignNodeStyles(webState(), {
        nodeId: "card",
        styles: { color: "blue" },
        responsiveContext: "mobile",
      }),
    ).toThrow("Responsive style mutation");
    expect(() =>
      mutateDesignNodeStyles(webState(), {
        nodeId: "card",
        styles: { color: "blue" },
        stateContext: "hover",
      }),
    ).toThrow("Only a component with a hover variant has that state");
  });

  it("keeps an existing inline declaration in its authored location", () => {
    const html = FRAME_HTML.replace(
      'class="card"',
      "class=\"card\" style=' color : red ; padding: 4px;'",
    );
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": html, "styles.css": FRAME_CSS },
    });
    const mutation = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { color: "blue" },
    });
    expect(mutation.files["index.html"]).toBe(
      html.replace("color : red", "color : blue"),
    );
    expect(mutation.files["styles.css"]).toBe(FRAME_CSS);
    expect(mutation.decisions[0]?.reason).toBe("existing-inline");
  });

  it("quotes an unquoted style attribute before adding values that contain whitespace", () => {
    const html = FRAME_HTML.replace(
      'class="card"',
      "class=card style=color:red",
    );
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": html, "styles.css": "" },
    });
    const mutation = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { padding: "12px 16px" },
      scope: "inline",
    });

    expect(mutation.files["index.html"]).toContain(
      'class=card style="color:red; padding:12px 16px;"',
    );
    expect(
      createDesignWebDocumentState({
        documentId: "document-1",
        entryFile: "index.html",
        files: {
          "index.html": mutation.files["index.html"]!,
          "styles.css": "",
        },
      }).files["index.html"],
    ).toContain('style="color:red; padding:12px 16px;"');
  });

  it("ignores malformed neighboring inline declarations during provenance", () => {
    const html = FRAME_HTML.replace(
      'class="card"',
      'class="card" style="??? : broken; color: red;"',
    );
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": html, "styles.css": "" },
    });
    expect(
      readDesignStyleProvenance(state, {
        nodeId: "card",
        property: "color",
      }),
    ).toMatchObject({
      origin: "inline",
      confidence: "exact",
      winner: { value: "red" },
    });
  });

  it("does not attribute nested child declarations to their parent rule", () => {
    const css = '[data-oid="card"] { & .child { color: blue; } }';
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": FRAME_HTML, "styles.css": css },
    });
    expect(
      readDesignStyleProvenance(state, {
        nodeId: "card",
        property: "color",
      }),
    ).toMatchObject({ origin: "computed", confidence: "computed-only" });
    const mutation = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { color: "green" },
    });
    expect(mutation.files["styles.css"]).toBe(css);
    expect(mutation.files["index.html"]).toContain('style="color:green;"');
  });

  it("never confuses legacy head plumbing with a selectable body node", () => {
    const html = FRAME_HTML.replace(
      "<head>",
      '<head><style data-oid="card">.legacy{color:red}</style>',
    );
    const state = createDesignWebDocumentState({
      documentId: "document-1",
      entryFile: "index.html",
      files: { "index.html": html, "styles.css": FRAME_CSS },
    });
    const mutation = mutateDesignNodeStyles(state, {
      nodeId: "card",
      styles: { border: "1px solid red" },
      scope: "inline",
    });
    expect(mutation.files["index.html"]).toContain(
      '<article data-oid="card" class="card" style="border:1px solid red;">',
    );
    expect(mutation.files["index.html"]).toContain(
      '<style data-oid="card">.legacy{color:red}</style>',
    );
  });
});
