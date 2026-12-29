import { describe, expect, it } from "vitest";
import { sanitizeDesignFrameMarkup } from "../document";
import { withDesignTheme } from "../source";

describe("authored render source sanitization", () => {
  it("shows plain content in closed components and preserves authored markup", () => {
    const label = '<a class="label" href="#title">Title</a>';
    const open = `<z-panel><template shadowrootmode="open">${label}</template></z-panel>`;
    const content = `<section>${label}<area href="#title" alt="Title"><svg><a xlink:href="#title">Icon</a></svg>` +
      '<button>Action</button><input value="Title"></section>';
    const closed = (inside: string) => `<z-panel><template shadowrootmode="closed">${inside}</template></z-panel>`;
    const source = label + closed(content) + open;
    const shown = sanitizeDesignFrameMarkup(source);
    expect(shown).toBe(label + closed('<section><a class="label">Title</a><area alt="Title"><svg><a>Icon</a></svg>' +
      '<button>Action</button><input value="Title"></section>') + open);
    expect(source).toBe(label + closed(content) + open);
  });

  it("preserves following content when an active container has nested active attributes", () => {
    const source =
      '<html><body><object><a href="javascript:alert(1)">hidden</a></object><main data-oid="retained">Visible content</main></body></html>';
    expect(sanitizeDesignFrameMarkup(source)).toBe(
      '<html><body><main data-oid="retained">Visible content</main></body></html>',
    );
  });
  it("keeps the look of a link that leaves the design, never its address", () => {
    const away = '#zeros-web-address';
    for (const address of ["https://example.com/a?b", "//example.com", "/\\example.com", " ht&#x9;tps://example.com", "HTTP:example.com", "mailto:a@example.com", "zeros-design://x"])
      expect(sanitizeDesignFrameMarkup(`<body><p><a class="more" href="${address}" target="_blank">more</a></p></body>`), address)
        .toBe(`<body><p><a class="more" href="${away}" target="_blank">more</a></p></body>`);
    expect(sanitizeDesignFrameMarkup('<body><div><template shadowrootmode="open"><a href=https://example.com>more</a></template></div><svg><a xlink:href="https://example.com"/></svg></body>'))
      .toBe(`<body><div><template shadowrootmode="open"><a href="${away}">more</a></template></div><svg><a xlink:href="${away}"/></svg></body>`);
    const inside = '<body><a href="#details">1</a><a href="pricing.html#plans">2</a><a href="../page-2/a:b.html">3</a><a>4</a></body>';
    expect(sanitizeDesignFrameMarkup(inside)).toBe(inside);
  });
  it("shows a link without an address where the runtime can't hear it", () => {
    for (const [source, shown] of [
      ['<x-a><template shadowrootmode="closed"><p><a class="more" href="#details">1</a></p><area href="pricing.html"></template></x-a>',
        '<x-a><template shadowrootmode="closed"><p><a class="more">1</a></p><area></template></x-a>'],
      ['<x-a><template shadowrootmode="closed"><x-b><template shadowrootmode="open"><a href="#details">1</a></template></x-b></template></x-a>',
        '<x-a><template shadowrootmode="closed"><x-b><template shadowrootmode="open"><a>1</a></template></x-b></template></x-a>'],
      ['<svg><a href="#x"><set attributeName="href" to="https://example.com"/><animate attributeName="xlink:href" values="a;b"/><animate attributeName="x" values="0;9"/></a></svg>',
        '<svg><a href="#x"><animate attributeName="x" values="0;9"/></a></svg>'],
      ['<select><option title="<a href=x>" onclick="<a >">One<a href="https://example.com" title="a>b">two</a><!-- <a href=x> --></option></select>',
        '<select><option title="<a href=x>">Onetwo<!-- <a href=x> --></option></select>'],
    ] as const) expect(sanitizeDesignFrameMarkup(`<body>${source}</body>`)).toBe(`<body>${shown}</body>`);
  });
  it("handles deeply nested generated markup without exhausting the JavaScript stack", () => {
    const source =
      "<div>".repeat(6_000) +
      '<a onclick="alert(1)">Text</a>' +
      "</div>".repeat(6_000);
    expect(sanitizeDesignFrameMarkup(source)).toBe(
      source.replace(' onclick="alert(1)"', ""),
    );
  });
});

describe("frame theme selection", () => {
  it("sets the theme on the html element the way the canvas Themes control does", () => {
    expect(withDesignTheme('<!doctype html><html lang="en"><body></body></html>', "light")).toBe(
      '<!doctype html><html data-zd-theme="light" lang="en"><body></body></html>',
    );
    expect(withDesignTheme("<!DOCTYPE html><HTML><body></body></HTML>", "light")).toBe(
      '<!DOCTYPE html><HTML data-zd-theme="light"><body></body></HTML>',
    );
  });
  it("replaces an authored theme and adds an html tag when the frame has none", () => {
    expect(withDesignTheme("<html data-zd-theme='dark'><body></body></html>", "light")).toBe(
      '<html data-zd-theme="light"><body></body></html>',
    );
    expect(withDesignTheme("<!doctype html><main>Home</main>", "light")).toBe(
      '<!doctype html><html data-zd-theme="light"><main>Home</main>',
    );
  });
  it("refuses names the canvas cannot select", () => {
    expect(() => withDesignTheme("<html></html>", '"><script>')).toThrow(/theme/);
  });
});
