import { describe, expect, it } from "vitest";

import { designComponentSlotNodeId } from "@zeros/protocol/design-runtime";

import {
  assertSafeDesignHtmlDocument,
  assertSafeDesignHtmlFragment,
  healDesignHtmlIdentities,
  mutateDesignNodeDeleteSource,
  mutateDesignNodeDuplicateSource,
  mutateDesignNodeAttributeSource,
  mutateDesignNodeHtmlSource,
  mutateDesignNodeTextSource,
  parseDesignWebProjection,
} from "../html";
import { mutateDesignNodeStyles } from "../css";
import { createDesignWebDocumentState } from "../revision";
import { FRAME_HTML, webState } from "./fixtures";

describe("HTML source adapter", () => {
  it.each(["data-zd-own-style", "data-zd-source-style"])("refuses render-only %s in authored mutations", (attribute) => {
    expect(() => mutateDesignNodeAttributeSource('<div data-oid="target"></div>', "target", attribute, "color: red")).toThrow(/Render-only/);
    expect(() => assertSafeDesignHtmlFragment(`<div ${attribute}="color: red"></div>`)).toThrow(/Render-only/);
  });
  it("validates URL attribute mutations at the containing page and retains root behavior", () => {
    const source = '<img data-oid="image" src="local.png">';
    expect(
      mutateDesignNodeAttributeSource(
        source,
        "image",
        "src",
        "../assets/a.png",
        "page-1/home.html",
      ),
    ).toContain('src="../assets/a.png"');
    expect(() =>
      mutateDesignNodeAttributeSource(
        source,
        "image",
        "src",
        "../../outside.png",
        "page-1/home.html",
      ),
    ).toThrow(/inside/i);
    expect(
      mutateDesignNodeAttributeSource(
        source,
        "image",
        "src",
        "assets/a.png",
        "home.html",
      ),
    ).toContain('src="assets/a.png"');
    expect(() =>
      mutateDesignNodeAttributeSource(
        source,
        "image",
        "src",
        "../assets/a.png",
        "home.html",
      ),
    ).toThrow(/inside/i);
  });

  it("validates contained parent references using the source file's location", () => {
    const html = '<!doctype html><html><head><link rel="stylesheet" href="../tokens.css"><style>.hero { background-image:url(../assets/image.png); }</style></head><body><img src="../assets/image.png" style="background-image:url(./local.png)"></body></html>';
    expect(() => assertSafeDesignHtmlDocument(html, "page-1/home.html")).not.toThrow();
    expect(() => assertSafeDesignHtmlDocument(html)).toThrow();
    expect(() => assertSafeDesignHtmlDocument(html.replaceAll("../assets", "../../assets"), "page-1/home.html")).toThrow();
  });
  it.each([
    '<!doctype html><html><body><main data-oid="red"></main></body></html>',
    '<!doctype html><html><head><title>Design</title></head><main data-oid="red"></main></html>',
    '<main data-oid="red"></main>',
    '<main data-oid="red"></main></body>',
    "<!doctype html><head><title>Empty</title></head></body></html>",
    "<!doctype html><html><head><title>Empty</title></head></html>",
  ])(
    "appends frame children safely with authored or implicit body tags: %s",
    (source) => {
      const child = '<div data-oid="new-child"></div>';
      const updated = mutateDesignNodeHtmlSource(
        source,
        "::zeros-document-body",
        child,
        "append",
      );
      expect(updated).toContain(`${child}</body>`);
      if (source.includes('data-oid="red"'))
        expect(updated).toContain('<main data-oid="red"></main>');
      expect(updated).not.toContain('data-oid="::zeros-document-body"');
      expect(updated.match(/<\/body>/g)).toHaveLength(1);
      expect(() =>
        mutateDesignNodeHtmlSource(
          source,
          "::zeros-document-body",
          child,
          "replace-inner",
        ),
      ).toThrow("only be appended");
      expect(() =>
        mutateDesignNodeDeleteSource(source, "::zeros-document-body"),
      ).toThrow("not found");
    },
  );
  it("projects stable hierarchy and exact authored spans", () => {
    const state = webState();
    const projection = parseDesignWebProjection({
      documentId: state.documentId,
      revision: state.revision,
      entryFile: state.entryFile,
      source: FRAME_HTML,
    });
    expect(projection.rootIds).toEqual(["root"]);
    expect(projection.nodes.map((node) => [node.id, node.parentId])).toEqual([
      ["root", null],
      ["card", "root"],
      ["label", "card"],
    ]);
    const label = projection.nodes.find((node) => node.id === "label")!;
    expect(
      FRAME_HTML.slice(label.startTag.startOffset, label.startTag.endOffset),
    ).toBe('<span data-oid="label">');
    expect(label.directText).toBe("Hello");
    expect(projection.diagnostics).toEqual([]);
  });

  it("heals missing and duplicate identities once with minimal source edits", () => {
    const source =
      '<html><body><main data-oid="same"><div></div><p data-oid="same">Text</p></main></body></html>';
    const first = healDesignHtmlIdentities(source);
    const second = healDesignHtmlIdentities(first.source);
    expect(first.healed).toBe(2);
    expect(first.source.replace(/ data-oid="[^"]+"/g, "")).toBe(
      source.replace(/ data-oid="[^"]+"/g, ""),
    );
    expect(second).toEqual({ source: first.source, changed: false, healed: 0 });
  });

  it("keeps identity when formatting and hierarchy change externally", () => {
    const moved = `<!doctype html><html><body>
      <main data-oid="root">
        <span data-oid="label">Hello</span>
        <article class="card" data-oid="card"></article>
      </main>
    </body></html>`;
    const projection = parseDesignWebProjection({
      documentId: "document-1",
      revision: "external-revision",
      entryFile: "index.html",
      source: moved,
    });

    expect(projection.nodes.map((node) => node.id)).toEqual([
      "root",
      "label",
      "card",
    ]);
    expect(projection.nodes.find((node) => node.id === "label")).toMatchObject({
      parentId: "root",
      directText: "Hello",
    });
  });

  it("mutates only the requested text or attribute bytes", () => {
    const text = mutateDesignNodeTextSource(FRAME_HTML, "label", "A & B");
    expect(text).toBe(FRAME_HTML.replace("Hello", "A &amp; B"));
    const attributed = mutateDesignNodeAttributeSource(
      text,
      "card",
      "aria-label",
      "Card & details",
    );
    expect(attributed).toContain(
      'class="card" aria-label="Card &amp; details"',
    );
    expect(
      mutateDesignNodeAttributeSource(attributed, "card", "aria-label", null),
    ).toBe(text);
  });

  it("edits only direct text spans for a default-slot target", () => {
    const source = '<zd-card data-oid="host">before &amp;<!--keep--><span data-oid="default">nested &amp; text</span>middle <b data-oid="named" slot="actions">named &amp; text</b> after</zd-card>';
    expect(
      mutateDesignNodeTextSource(source, designComponentSlotNodeId("host", ""), "new & <text>"),
    ).toBe('<zd-card data-oid="host">new &amp; &lt;text&gt;<!--keep--><span data-oid="default">nested &amp; text</span><b data-oid="named" slot="actions">named &amp; text</b></zd-card>');
  });

  it("inserts default-slot text before children and rejects other virtual slots", () => {
    const source = '<zd-card data-oid="host"><!--keep--><span data-oid="child">nested</span></zd-card>';
    expect(mutateDesignNodeTextSource(source, designComponentSlotNodeId("host", ""), "first"))
      .toBe('<zd-card data-oid="host">first<!--keep--><span data-oid="child">nested</span></zd-card>');
    expect(() => mutateDesignNodeTextSource(source, designComponentSlotNodeId("host", "actions"), "no"))
      .toThrow(/non-default component slot/);
    expect(() => mutateDesignNodeTextSource(source, "host", "no"))
      .toThrow(/contains element children/);
  });

  it("validates inserted asset URLs relative to a page frame and rejects escapes", () => {
    expect(mutateDesignNodeHtmlSource(FRAME_HTML, "card", '<img src="../assets/a.png">', "append", "page-1/home.html"))
      .toContain('<img src="../assets/a.png">');
    expect(() => mutateDesignNodeHtmlSource(FRAME_HTML, "card", '<img src="../../outside.png">', "append", "page-1/home.html"))
      .toThrow(/inside the design document/);
    expect(() => mutateDesignNodeHtmlSource(FRAME_HTML, "card", '<img src="../outside.png">'))
      .toThrow(/inside the design document/);
  });

  it("rejects active HTML and heals inserted visual nodes", () => {
    expect(() =>
      mutateDesignNodeHtmlSource(FRAME_HTML, "card", "<script>bad()</script>"),
    ).toThrow("Active design element");
    const inserted = mutateDesignNodeHtmlSource(
      FRAME_HTML,
      "card",
      "<strong>New</strong>",
      "append",
    );
    const healed = healDesignHtmlIdentities(inserted);
    expect(healed.source).toMatch(
      /<strong data-oid="o-[a-f0-9]{8}">New<\/strong>/,
    );
  });

  it.each(["", " !important"])("keeps both layers editable with their own declarations%s", priority => {
    const rule = `[data-oid=card]{padding:8px${priority}}`;
    const original = `<style>${rule}</style><div data-oid="card">Card</div>`;
    const copy = mutateDesignNodeDuplicateSource(original, "card", "copy");
    const otherRule = `[data-oid="copy"]{padding:8px${priority}}`;
    for (const [id, untouched] of [["card", otherRule], ["copy", rule]] as const) {
      for (const padding of ["20px", null]) {
        const state = createDesignWebDocumentState({ documentId: "page", entryFile: "index.html", files: { "index.html": copy } });
        const edited = mutateDesignNodeStyles(state, { nodeId: id, styles: { padding } }).files["index.html"]!;
        expect(edited).toContain(untouched);
        expect(edited.match(/padding:8px/g)).toHaveLength(1);
        if (padding) expect(edited).toContain(`padding:20px${priority}`);
        else expect(edited).not.toContain("style=");
      }
    }
  });

  it("keeps a negated selector flat and copies only the matching branch of a group", () => {
    const rules = '[data-oid=card], .other{padding:8px}b:not([data-oid=card]){color:red}';
    const source = `<style>${rules}</style><b data-oid="card">A</b>`;
    const copied = mutateDesignNodeDuplicateSource(source, "card", "second");
    const again = mutateDesignNodeDuplicateSource(copied, "second", "third");
    expect(again).toContain('[data-oid=card], .other{padding:8px}');
    expect(again.match(/\.other/g)).toHaveLength(1);
    expect(again).toContain('b:not([data-oid=card],[data-oid="second"],[data-oid="third"]){color:red}');
  });

  it("carries an embedded sheet once and leaves its declaration removable", () => {
    const source = '<section data-oid="card"><style>[data-oid=card]{padding:8px}</style>Card</section>';
    const copy = mutateDesignNodeDuplicateSource(source, "card", "second");
    expect(copy).toBe(source + '<section data-oid="second"><style>[data-oid="second"]{padding:8px}</style>Card</section>');
    const state = createDesignWebDocumentState({ documentId: "page", entryFile: "index.html", files: { "index.html": copy } });
    const edited = mutateDesignNodeStyles(state, { nodeId: "second", styles: { padding: null } });
    expect(edited.files["index.html"]).toBe(copy.replace('[data-oid="second"]{padding:8px}', '[data-oid="second"]{}'));
  });

  it("makes 300 copies without nesting the original selector", () => {
    let page = '<style>[data-oid=card]{color:teal}</style><div data-oid="card">A</div>';
    for (let i = 0; i < 300; i++) page = mutateDesignNodeDuplicateSource(page, "card", "copy-" + i);
    expect(page.match(/color:teal/g)).toHaveLength(301);
    expect(page).not.toContain(":is(");
  }, 30_000);

  it("carries nested selectors to a copy and a copy of that copy", () => {
    const styles = String.raw`@media screen { [data-oid=page] > [data-oid='card'] {
  & [data-oid="l\61 bel"]:not([data-oid=card]) { color: teal }
} }
.other { content: '[data-oid=card]' }`;
    const html = `<style>${styles}</style><main data-oid="page"><div data-oid="card"><b data-oid="label">A</b></div></main>`;
    const copy = mutateDesignNodeDuplicateSource(html, "card", "copy");
    expect(copy).toContain(`[data-oid=page] > [data-oid="copy"]`);
    expect(copy).toContain(String.raw`& [data-oid="copy-label"]:not([data-oid="copy"])`);
    expect(copy).toContain(".other { content: '[data-oid=card]' }");
    expect(mutateDesignNodeDuplicateSource(copy, "copy", "next")).toContain('[data-oid="next-copy-label"]');
  });

  it("duplicates a subtree with fresh stable identities and deletes it exactly", () => {
    const duplicated = mutateDesignNodeDuplicateSource(
      FRAME_HTML,
      "card",
      "card-copy",
    );
    expect(duplicated).toContain('data-oid="card-copy"');
    expect(duplicated).toContain('data-oid="card-copy-label"');
    expect(duplicated.match(/class="card"/g)).toHaveLength(2);
    expect(mutateDesignNodeDeleteSource(duplicated, "card-copy")).toBe(
      FRAME_HTML,
    );
  });

  it("keeps linked component host options, styles, parts, and slot content while reseeding identities", () => {
    const source = '<!doctype html><html><body><zd-chip data-oid="host" zd-variant="compact" width="420" class="host-override" style="--host-color: red" zd-style-root="color: blue" zd-style-chip-label="font-weight: 700"><span data-oid="label" slot="label" style="font-weight: 700">Chip</span></zd-chip></body></html>';
    const duplicated = mutateDesignNodeDuplicateSource(source, "host", "host-copy");
    expect(duplicated).toContain('<zd-chip data-oid="host-copy" zd-variant="compact" width="420" class="host-override" style="--host-color: red" zd-style-root="color: blue" zd-style-chip-label="font-weight: 700">');
    expect(duplicated).toContain('slot="label" style="font-weight: 700">Chip');
    const identities = [...duplicated.matchAll(/data-oid="([^"]+)"/g)].map((match) => match[1]);
    expect(new Set(identities).size).toBe(identities.length);
    expect(duplicated).toContain('data-oid="host" zd-variant="compact" width="420"');
  });

  it("preserves a large authored subtree and its neighbors through copy and delete", () => {
    const children = Array.from({ length: 1_000 }, (_, index) =>
      `<div class='item' data-oid="node-${index}"><!-- ${index} --><span data-oid="label-${index}">A &amp; B</span></div>`,
    ).join("\n");
    const subtree = `<main data-oid="root">\n${children}\n</main>`;
    const before = '<!doctype html><html><head><style>.item { color: red }</style></head><body>\n';
    const after = '\n<aside data-oid="copy-node-0">Neighbor</aside></body></html>';
    const source = before + subtree + after;
    const copied = mutateDesignNodeDuplicateSource(source, "root", "copy");
    expect(copied.startsWith(before + subtree)).toBe(true);
    expect(copied.endsWith(after)).toBe(true);
    expect(copied).toContain('data-oid="copy-node-0-2"');
    expect(copied).toContain('data-oid="copy-label-999"');
    expect(mutateDesignNodeDeleteSource(copied, "copy")).toBe(source);
    expect(mutateDesignNodeDeleteSource(copied, "root").replaceAll(/data-oid="[^"]+"/g, "data-oid"))
      .toBe(source.replaceAll(/data-oid="[^"]+"/g, "data-oid"));
  });

  it("repairs a thousand missing identities without rewriting authored bytes", () => {
    const source = '<!doctype html><html><body>' + Array.from({ length: 1_000 }, (_, index) =>
      `<section class='item'>${index} &amp; text<!-- preserve spacing --><img src='assets/a.png' /></section>`,
    ).join("\r\n") + "</body></html>";
    const healed = healDesignHtmlIdentities(source);
    expect(healed.healed).toBe(2_000);
    expect(healed.source.replaceAll(/ data-oid="[^"]+"/g, "")).toBe(source);
    expect(new Set([...healed.source.matchAll(/ data-oid="([^"]+)"/g)].map(match => match[1])).size).toBe(2_000);
    expect(healDesignHtmlIdentities(healed.source)).toEqual({ source: healed.source, changed: false, healed: 0 });
  });

  it("allows only local contained URL references in HTML and CSS", () => {
    expect(() =>
      assertSafeDesignHtmlFragment(
        '<img src="assets/photo.png"><a href="#details" style="background:url(./assets/bg.png)">Details</a>',
      ),
    ).not.toThrow();
    for (const fragment of [
      '<img src="https://example.com/tracker.png">',
      '<img src="../outside.png">',
      '<img srcset="assets/local.png 1x, //example.com/remote.png 2x">',
      '<div style="background:url(../outside.png)"></div>',
      '<style>@import "https://example.com/theme.css";</style>',
      '<iframe srcdoc="<p>active</p>"></iframe>',
      '<svg><image><set attributeName="href" to="https://example.com/x.png"/></image></svg>',
      '<svg><a><animate attributeName="xlink:href" values="https://example.com"/></a></svg>',
      '<div style="background:\\75 rl(https://example.com/x.png)"></div>',
    ]) {
      expect(() => assertSafeDesignHtmlFragment(fragment)).toThrow();
    }
  });

  const WEB_ADDRESSES = [
    "https://example.com", "http://example.com/a/b?c=d#e", "HTTPS://Example.com:8443/", "https://例え.jp/ページ",
    "mailto:hello@example.com?subject=Hi", "tel:+49-30-1234",
  ];
  const REFUSED_ADDRESSES = [
    "javascript:alert(1)", "JaVaScRiPt:alert(1)", " javascript:alert(1)", "java\tscript:alert(1)", "java\nscript:alert(1)", "\u0001javascript:alert(1)",
    "vbscript:x", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "blob:https://example.com/1", "about:blank",
    "zeros-design://frame/home.html", "//example.com", "/\\example.com", "https:example.com", "https:/example.com", "https:\\\\example.com",
    "https://", "https://?q", "https://user:word@example.com", "https://user@example.com", "https://exa mple.com", "https://example.com/\u202egnp.exe",
    "https://example\u200b.com", " https://example.com", "mailto:", "mailto:a@b@c", "tel:javascript:alert(1)", `https://example.com/${"a".repeat(2_048)}`,
  ];

  it("lets a link in a text lead to a web address, and nothing else", () => {
    const link = (address: string) => `<p>Read <a href="${address.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">more</a></p>`;
    for (const address of WEB_ADDRESSES) expect(() => assertSafeDesignHtmlFragment(link(address)), address).not.toThrow();
    for (const address of REFUSED_ADDRESSES) expect(() => assertSafeDesignHtmlFragment(link(address)), JSON.stringify(address)).toThrow();
    expect(() => assertSafeDesignHtmlFragment('<a href="j&#x61;vascript&colon;alert(1)">x</a>')).toThrow();
    for (const other of ['<img src="$">', '<area href="$">', '<link rel="stylesheet" href="$">', '<form action="$"></form>', '<button formaction="$">x</button>',
      '<video poster="$"></video>', '<svg><a href="$"><text>x</text></a></svg>', '<svg><a xlink:href="$"><text>x</text></a></svg>', '<svg><use href="$"/></svg>'])
      expect(() => assertSafeDesignHtmlFragment(other.replaceAll("$", "https://example.com")), other).toThrow();
  });

  it("sets a link's address by the same rule", () => {
    const source = '<body><p><a data-oid="link" href="#top">more</a><img data-oid="image" src="assets/a.png"><svg><a data-oid="drawn"><text>x</text></a></svg></p></body>';
    const set = (node: string, name: string, value: string) => mutateDesignNodeAttributeSource(source, node, name, value);
    for (const address of WEB_ADDRESSES) expect(set("link", "href", address), address).toContain(`href="${address}"`);
    for (const address of REFUSED_ADDRESSES) expect(() => set("link", "href", address), JSON.stringify(address)).toThrow();
    for (const [node, name] of [["image", "src"], ["image", "href"], ["drawn", "href"], ["link", "xlink:href"], ["link", "action"]] as const)
      expect(() => set(node, name, "https://example.com"), `${node} ${name}`).toThrow("inside the design document");
  });

  it("validates component files as complete documents", () => {
    expect(() =>
      assertSafeDesignHtmlDocument(
        '<!doctype html><html><head><style>zd-card{display:block}</style></head><body><article data-zid="root">Card</article></body></html>',
      ),
    ).not.toThrow();
    expect(() =>
      assertSafeDesignHtmlDocument(
        "<!doctype html><html><body><script>alert(1)</script></body></html>",
      ),
    ).toThrow("Active design element");
  });
});

describe("derived layer ids", () => {
  const derived = (source: string) => [...healDesignHtmlIdentities(source, { native: true }).source.matchAll(/data-oid="([^"]+)"/g)].map((match) => match[1]!);

  it("never give a layer another layer's id after a layer is added above it", () => {
    const [, one, two] = derived("<main><p>One</p><p>Two</p></main>");
    const [, zero, movedOne, movedTwo] = derived("<main><p>Zero</p><p>One</p><p>Two</p></main>");
    expect(zero).not.toBe(one);
    expect(movedOne).not.toBe(two);
    expect(movedTwo).not.toBe(one);
  });

  it("keep every other layer's id when one layer's style, text or attributes change", () => {
    const source = '<main><section class="a"><p>One</p><p>Two</p></section><p>Three</p></main>';
    const before = derived(source);
    const after = derived(source.replace('class="a"', 'class="a" style="color: red"').replace(">One<", ">Uno<"));
    expect([after[0], after[3], after[4]]).toEqual([before[0], before[3], before[4]]);
  });
});

describe("deleting a layer", () => {
  it("removes a layer alone on its line with its indentation and newline", () => {
    const source = '<main data-oid="root">\n  <p data-oid="one">One</p>\n  <p data-oid="two">Two</p>  \r\n  <p data-oid="three">Three</p>\n</main>';
    expect(mutateDesignNodeDeleteSource(source, "one")).toBe(
      '<main data-oid="root">\n  <p data-oid="two">Two</p>  \r\n  <p data-oid="three">Three</p>\n</main>',
    );
    expect(mutateDesignNodeDeleteSource(source, "two")).toBe(
      '<main data-oid="root">\n  <p data-oid="one">One</p>\n  <p data-oid="three">Three</p>\n</main>',
    );
  });

  it("leaves no stray carriage return in a CRLF frame", () => {
    const source = '<main data-oid="root">\r\n  <p data-oid="one">One</p>\r\n  <p data-oid="two">Two</p>\r\n</main>';
    expect(mutateDesignNodeDeleteSource(source, "one")).toBe('<main data-oid="root">\r\n  <p data-oid="two">Two</p>\r\n</main>');
  });

  it("leaves the rest of a shared line as written", () => {
    const source = '<main data-oid="root">\n  <b data-oid="a">A</b> <i data-oid="b">B</i>\n</main>';
    expect(mutateDesignNodeDeleteSource(source, "a")).toBe('<main data-oid="root">\n   <i data-oid="b">B</i>\n</main>');
    expect(mutateDesignNodeDeleteSource(source, "b")).toBe('<main data-oid="root">\n  <b data-oid="a">A</b> \n</main>');
  });
  it("preserves grouping when a legacy wrapper or a subtree containing one is pasted", () => {
    const source = '<main data-oid="parent"><div data-oid="selection-group-old"><b data-oid="label"></b></div></main>';
    const direct = mutateDesignNodeDuplicateSource(source, "selection-group-old", "copy-1");
    expect(direct).toContain('data-oid="copy-1" data-zeros-selection-wrapper');
    const nested = mutateDesignNodeDuplicateSource(source, "parent", "copy-2");
    expect(nested).toContain('data-oid="copy-2-selection-group-old" data-zeros-selection-wrapper');
    expect(nested).not.toContain('data-oid="copy-2" data-zeros-selection-wrapper');
  });

});
