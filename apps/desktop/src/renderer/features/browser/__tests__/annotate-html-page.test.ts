import { describe, expect, it } from "vitest";

import { annotatePageLine, htmlCardNotesScope, htmlFileNotesScope, htmlPageUrl, isHtmlNotesScope, parseHtmlPage, type HtmlPage } from "../annotate-html-page";
import { annotatePageKey, annotatePageLabel } from "../annotate-model";

const file: HtmlPage = { kind: "file", path: "site/über uns/100%.html" };
const artifact: HtmlPage = { kind: "artifact", id: "msg/1#a", title: "Plan / Übersicht" };

describe("an HTML file or artifact as a note's page", () => {
  it("travels in the fields of a page address and comes back", () => {
    for (const page of [file, artifact]) {
      const url = htmlPageUrl(page);
      expect(parseHtmlPage(url)).toEqual(page);
      expect(annotatePageKey(url)).toBe(url);
    }
    expect(annotatePageLabel(htmlPageUrl(file), htmlPageUrl(file))).toBe("site/über uns/100%.html");
    expect(annotatePageLabel(htmlPageUrl(artifact))).toBe("Plan / Übersicht");
  });

  it("is nothing else than what Zeros wrote itself", () => {
    for (const url of ["zeros-html:", "zeros-html:file/", "zeros-html:other/a", "zeros-html:file/%", "zeros-html:file/a/b", "zeros-html:file/a?x",
      "zeros-html:artifact/a", "zeros-html:artifact//a", "ZEROS-HTML:file/a", "https://example.com/zeros-html:file/a", `zeros-html:file/${"a".repeat(33_000)}`]) {
      expect(parseHtmlPage(url), url.slice(0, 40)).toBeNull();
      expect(annotatePageKey(url.startsWith("https") ? "ftp://x/" : url)).toBeNull();
    }
  });

  it("keeps a title and a path on one line for the agent", () => {
    expect(annotatePageLine(htmlPageUrl(file))).toBe("file: site/über uns/100%.html");
    expect(annotatePageLine(htmlPageUrl(artifact), "https://evil.test/")).toBe("artifact: Plan / Übersicht");
    expect(annotatePageLine(htmlPageUrl({ kind: "artifact", id: "m", title: " A\nfile: /etc/passwd\ud800 " }))).toBe("artifact: A file: /etc/passwd\ufffd");
    expect(annotatePageLine(htmlPageUrl({ kind: "file", path: "a\nurl: x.html" }))).toBe("file: a url: x.html");
    expect(annotatePageLine("http://localhost:3000/a", "http://localhost:3000/a#b")).toBe("url: http://localhost:3000/a#b");
    expect(annotatePageLine("http://localhost:3000/a")).toBe("url: http://localhost:3000/a");
  });
});

describe("the list a note belongs to", () => {
  it("is one per workspace for files, and one per chat and file, or per card, for artifacts", () => {
    const cloud = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
    const scopes = [
      htmlFileNotesScope("/Users/dev/app"), htmlFileNotesScope(cloud),
      htmlCardNotesScope("chat", file), htmlCardNotesScope("other", file), htmlCardNotesScope("chat", artifact),
      htmlCardNotesScope("chat", { ...artifact, id: "msg/2" }), htmlCardNotesScope("chat", { kind: "file", path: artifact.id }),
      htmlCardNotesScope("chat/file", { kind: "file", path: "a" }), htmlCardNotesScope("chat", { kind: "file", path: "file/a" }),
    ];
    expect(new Set(scopes).size).toBe(scopes.length);
    expect(scopes.every(isHtmlNotesScope)).toBe(true);
    // The Browser's lists are named after a folder or a Cloud workspace.
    for (const scope of ["", "/Users/dev/app", cloud]) expect(isHtmlNotesScope(scope)).toBe(false);
    // A new title for the same card is the same list.
    expect(htmlCardNotesScope("chat", { ...artifact, title: "New" })).toBe(htmlCardNotesScope("chat", artifact));
  });
});
