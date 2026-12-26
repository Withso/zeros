import { describe, expect, it, vi } from "vitest";

import type { DesignWorkspaceSnapshotWire } from "../../../platform/git";
import { nativeDesignIdentities } from "@zeros/design-web/html";
import { designComponentPartNodeId, type DesignRuntimeAuthoredStyle } from "@zeros/protocol/design-runtime";
import { parse } from "parse5";
import { designLayerPlace, designRulePlace } from "../design-code-place";
import { designCodeSteps, findDesignCode } from "../design-show-code";

const SOURCE = `<!doctype html>
<html>
  <head>
    <style>
      /* .card { width: 1px } */
      .card { width: calc(100% - 48px); }
      .card, .panel { gap: 8px }
      @media (max-width: 600px) { .card { width: 100%; } }
    </style>
    <style>.late{padding:4px 8px}.card{height:24px}</style>
  </head>
  <body>
    <main data-oid="root">
      <!-- <p data-oid="title"></p> -->
      <h1
        data-oid="title"
        style="max-width: 20px;
          width: 12px">Plans</h1>
      <p>Loose</p>
      <zd-card data-oid="copy"><template shadowrootmode="open"><b data-oid="deep">1</b></template></zd-card>
    </main>
  </body>
</html>`;

const text = (place: { line: number; column?: number } | null) => place && SOURCE.split("\n")[place.line - 1]!.slice((place.column ?? 1) - 1, (place.column ?? 1) + 11);

describe("the place of a layer", () => {
  it("is its opening tag, not a comment that looks like it", () => {
    expect(designLayerPlace(SOURCE, "title")).toEqual({ line: 15, column: 7 });
    expect(text(designLayerPlace(SOURCE, "deep"))).toBe('<b data-oid=');
    expect(designLayerPlace(SOURCE, "gone")).toBeNull();
  });
  it("is found for a layer without an id of its own", () => {
    const document = parse(SOURCE);
    const find = (node: { childNodes?: unknown[]; tagName?: string }): unknown => node.tagName === "p" ? node
      : (node.childNodes as typeof node[] | undefined)?.map(find).find(Boolean);
    const id = nativeDesignIdentities(document)(find(document as never) as never);
    expect(text(designLayerPlace(SOURCE, id))).toBe("<p>Loose</p>");
  });
  it("is the property where the layer sets it itself", () => {
    expect(designLayerPlace(SOURCE, "title", "width")).toEqual({ line: 18, column: 11 });
    expect(text(designLayerPlace(SOURCE, "title", "max-width"))).toBe("max-width: 2");
    expect(designLayerPlace(SOURCE, "title", "color")).toBeNull();
    expect(designLayerPlace('<p data-oid="a" style="padding-left: 1px; width: 1px; width: 2px; padding: 0">x</p>', "a", "width")?.column).toBe(55);
    expect(designLayerPlace('<p data-oid="a" style="padding-left: 1px; width: 1px; width: 2px; padding: 0">x</p>', "a", "padding-left")?.column).toBe(67);
  });
  it("is the body for the page itself", () => {
    expect(text(designLayerPlace(SOURCE, "::zeros-document-body"))).toBe("<body>");
  });
});

describe("the place of a rule", () => {
  const at = (selector: string, property: string, value: string) => text(designRulePlace(SOURCE, { selector, property, value }, true));
  it("is the declaration that says the value", () => {
    expect(at(".card", "width", "calc(100% - 48px)")).toBe("width: calc(");
    expect(at(".card", "width", "100%")).toBe("width: 100%;");
    expect(at(".card, .panel", "row-gap", "8px")).toBe("gap: 8px }");
  });
  it("reads every style element, also one on a single line", () => {
    expect(at(".card", "height", "24px")).toBe("height:24px}");
    expect(at(".late", "padding-left", "8px")).toBe("padding:4px ");
  });
  it("knows a selector as the browser writes it", () => {
    const css = "a:before , nav>a[href='x']\n{ color: red }\n[data-oid=hero] { top: 0 }";
    expect(designRulePlace(css, { selector: 'a::before, nav > a[href="x"]', property: "color", value: "red" }, false)).toEqual({ line: 2, column: 3 });
    expect(designRulePlace(css, { selector: '[data-oid="hero"]', property: "top", value: "0px" }, false)).toEqual({ line: 3, column: 19 });
  });
  it("says nothing for a rule that isn't there, or a file it can't read", () => {
    expect(at(".flex", "display", "flex")).toBeNull();
    expect(designRulePlace("@mixin a { {{ ", { selector: ".a", property: "top", value: "0" }, false)).toBeNull();
  });
  it("finds what a wider shorthand sets, and the last of equal values outside of layers", () => {
    const place = (css: string, property: string, value: string) => designRulePlace(css, { selector: ".a", property, value }, false)?.column;
    expect(place(".a { border: 1px solid red; margin: 0 }", "border-top-width", "1px")).toBe(6);
    expect(place(".a { width: 1px } .a { width: 1px }", "width", "1px")).toBe(24);
    expect(place(".a { width: 1px } @layer b { .a { width: 1px } }", "width", "1px")).toBe(6);
    expect(place(".a { width: 1px } .a { min-width: 1px }", "width", "1px")).toBe(6);
  });
});

describe("where the code of a layer is looked up", () => {
  const snapshot = {
    frames: [{ file: "home.html", width: 390, height: 844, sourceVersion: "a", instances: { hosts: { copy: { component: "card" } }, components: { card: { file: "card.html", frame: true } } } }],
    styleSources: [{ id: "app", path: "src/app.css" }],
  } as unknown as DesignWorkspaceSnapshotWire;
  const steps = (nodeId: string | null, authored?: Partial<DesignRuntimeAuthoredStyle>, property = "padding-left") =>
    designCodeSteps(snapshot, "Design/", { frame: "home.html", nodeId, ...(authored ? { style: { property, authored: { origin: "frame", value: "1px", ...authored } as DesignRuntimeAuthoredStyle } } : {}) });

  it("is the frame's file, and the component's for a part of a copy", () => {
    expect(steps(null)).toEqual([{ path: "Design/home.html" }]);
    expect(steps("title")[0]).toEqual({ path: "Design/home.html", layer: { nodeId: "title" } });
    expect(steps("copy")[0]).toEqual({ path: "Design/home.html", layer: { nodeId: "copy" } });
    expect(steps(designComponentPartNodeId("copy", "label"))[0]).toEqual({ path: "Design/card.html", layer: { nodeId: "label" } });
  });
  it("starts with the file that sets the value, and ends with the layer", () => {
    const paths = (authored: Partial<DesignRuntimeAuthoredStyle>) => steps("title", authored).map(({ path }) => path);
    const frame = ["Design/home.html", "Design/home.html"];
    expect(paths({ selector: ".a", origin: "source", sourceId: "app" })).toEqual(["src/app.css", ...frame]);
    expect(paths({ selector: ".a", origin: "linked", file: "tokens.css" })).toEqual(["Design/tokens.css", ...frame]);
    expect(paths({ selector: ".a", component: "card" })).toEqual(["Design/card.html", ...frame]);
    expect(paths({ selector: ".a", origin: "source", sourceId: "gone" })).toEqual(frame);
    expect(steps("title", { origin: "inline", declared: "padding" }).map(({ layer }) => layer?.property)).toEqual(["padding-left", "padding", undefined, undefined]);
    expect(steps("title", { selector: ".a" })[0]?.rule).toEqual({ selector: ".a", property: "padding-left", value: "1px", size: { width: 390, height: 844 } });
  });

  it("goes on where a file doesn't say it, and reads each file once", async () => {
    const read = vi.fn(async (path: string) => path.endsWith(".css") ? null : { kind: "text", content: SOURCE });
    expect(await findDesignCode(steps("title", { selector: ".flex", origin: "source", sourceId: "app" }), read))
      .toEqual({ path: "Design/home.html", place: { line: 15, column: 7 } });
    expect(read.mock.calls.map(([path]) => path)).toEqual(["src/app.css", "Design/home.html"]);
    expect(await findDesignCode(steps("gone"), read)).toEqual({ path: "Design/home.html", place: { line: 1 } });
    expect(await findDesignCode(steps("title"), async () => { throw new Error("offline"); })).toBeNull();
  });
  it("takes one step for a style attribute that names a shorthand", async () => {
    const source = '<body>\n<p data-oid="a" style="padding: 4px">x</p></body>';
    const found = await findDesignCode(steps("a", { origin: "inline" }), async () => ({ kind: "text", content: source }));
    expect(found?.place).toEqual({ line: 2, column: 24 });
  });
});
