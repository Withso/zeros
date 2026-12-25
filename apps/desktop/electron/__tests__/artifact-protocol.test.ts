import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ BrowserWindow: {}, protocol: {} }));

import { ARTIFACT_CSP, ArtifactDocuments, leavesArtifact } from "../artifact-protocol";

describe("artifact documents", () => {
  it("serves a document only at its own address, under its own script policy", async () => {
    const documents = new ArtifactDocuments();
    const url = documents.open(7, { html: "<script>document.title='ran'</script>" });
    expect(url).toMatch(/^zeros-artifact:\/\/artifact\/[a-f0-9]{64}$/);
    const response = documents.response({ url, method: "GET" });
    expect(await response.text()).toBe("<script>document.title='ran'</script>");
    expect(response.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("Content-Security-Policy")).toBe(ARTIFACT_CSP);
    expect(ARTIFACT_CSP).toContain("script-src 'unsafe-inline'");
    expect(ARTIFACT_CSP).toContain("connect-src 'none'");
    expect(ARTIFACT_CSP).toContain("sandbox allow-scripts");
    expect(documents.response({ url, method: "POST" }).status).toBe(404);
    expect(documents.response({ url: url + "?x", method: "GET" }).status).toBe(404);
    expect(documents.response({ url: url.replace(/.$/, "g"), method: "GET" }).status).toBe(404);
  });

  it("releases documents by address and by owning window", () => {
    const documents = new ArtifactDocuments();
    const first = documents.open(7, { html: "a" }), second = documents.open(7, { html: "b" }), other = documents.open(8, { html: "c" });
    documents.close(8, first);
    expect(documents.response({ url: first, method: "GET" }).status).toBe(200);
    documents.close(7, first);
    expect(documents.response({ url: first, method: "GET" }).status).toBe(404);
    documents.close(7);
    expect(documents.response({ url: second, method: "GET" }).status).toBe(404);
    expect(documents.response({ url: other, method: "GET" }).status).toBe(200);
  });

  it("rejects an empty or oversized document", () => {
    const documents = new ArtifactDocuments();
    expect(() => documents.open(7, { html: "" })).toThrow();
    expect(() => documents.open(7, { html: 1 })).toThrow();
    expect(() => documents.open(7, { html: "x".repeat(2_004_097) })).toThrow();
    // A Design frame has its images inside.
    expect(documents.open(7, { html: "x".repeat(2_004_097), kind: "design" })).toMatch(/^zeros-artifact:/);
    expect(() => documents.open(7, { html: "x".repeat(16 * 1024 * 1024 + 1), kind: "design" })).toThrow();
  });

  it("stops a loaded artifact from navigating itself elsewhere", () => {
    const loaded = "zeros-artifact://artifact/" + "a".repeat(64);
    for (const target of ["https://example.com/?data", "http://127.0.0.1/", "file:///etc/hosts", "data:text/html,x", "about:blank"]) {
      expect(leavesArtifact(loaded, target, false), target).toBe(true);
    }
    // The card reloading or replacing its own document, the first load of
    // the card's frame, other frames, and the app window.
    expect(leavesArtifact(loaded, "zeros-artifact://artifact/" + "b".repeat(64), false)).toBe(false);
    expect(leavesArtifact("", loaded, false)).toBe(false);
    expect(leavesArtifact("about:blank", loaded, false)).toBe(false);
    expect(leavesArtifact("https://example.com/", "https://example.com/next", false)).toBe(false);
    expect(leavesArtifact(loaded, "https://example.com/", true)).toBe(false);
  });
});
