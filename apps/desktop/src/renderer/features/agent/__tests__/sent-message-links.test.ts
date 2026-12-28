import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LocalLinkText } from "../local-links/text";

describe("sent message links", () => {
  it("links bare web URLs, preserving literal markup, whitespace and sentence punctuation", () => {
    const html = renderToStaticMarkup(createElement(LocalLinkText, {
      text: "<b>  (https://example.test/docs_(setup)).\nhttps://example.test/next?q=one&second=two",
      webLinks: true,
    }));
    expect(html).toBe(
      '&lt;b&gt;  (<a class="zeros-message-link" href="https://example.test/docs_(setup)" target="_blank" rel="noopener noreferrer">https://example.test/docs_(setup)</a>).\n' +
      '<a class="zeros-message-link" href="https://example.test/next?q=one&amp;second=two" target="_blank" rel="noopener noreferrer">https://example.test/next?q=one&amp;second=two</a>',
    );
  });

  it.each(["http://[::1]", "http://LocalHost:80", "http://[::1]:5173"])("preserves a typed loopback host in %s", (url) => {
    const html = renderToStaticMarkup(createElement(LocalLinkText, { text: `See [${url}].`, webLinks: true }));
    expect(html).toContain(`href="${url}"`);
    expect(html).toContain(`>${url}</a>].`);
  });

  it("leaves unsupported and credential-bearing URLs as text", () => {
    const text = "file:///tmp/a.png https://name:password@example.test/";
    const html = renderToStaticMarkup(createElement(LocalLinkText, { text, webLinks: true }));
    expect(html).toBe(text);
  });
});
