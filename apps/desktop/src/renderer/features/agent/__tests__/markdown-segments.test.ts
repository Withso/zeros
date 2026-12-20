import { describe, expect, it } from "vitest";

// Imported from the pure module (not ../markdown) so the suite runs in the
// node test env — markdown.ts pulls in DOMPurify, which needs a DOM. The
// rendering/split path is exercised in the app; this locks the detection +
// safety boundary, the part most likely to regress.
import { fileRefLocation, fileRefPath } from "../markdown-file-path";
import { chatMarkdownPathTarget } from "../chat-markdown-path";

describe("chat markdown file targets", () => {
  const cloud = "cloud://f16d9d8d-b02f-4f37-b2e2-dd15a490c02a/181dd92e-8f7e-4eba-a814-ae863729733a";
  it("keeps relative paths in their workspace in either placement", () => {
    for (const cwd of ["/Users/dev/repo", cloud])
      expect(chatMarkdownPathTarget("docs/setup.md", cwd, false)).toEqual({ kind: "workspace", path: "docs/setup.md" });
  });

  it("only offers Finder for Local host paths outside the chat workspace", () => {
    const local = "/Users/dev/repo";
    expect(chatMarkdownPathTarget("/Users/dev/repo/docs/setup.md", local, true)).toEqual({ kind: "workspace", path: "docs/setup.md" });
    for (const path of ["/Users/dev/repo-second/setup.md", "~/notes/setup.md"]) {
      expect(chatMarkdownPathTarget(path, local, true)).toEqual({ kind: "finder", path });
      expect(chatMarkdownPathTarget(path, cloud, false)).toBeNull();
      expect(chatMarkdownPathTarget(path, null, false)).toBeNull();
    }
  });
});

// fileRefPath decides which inline-code spans (and which `[name](href)` links)
// become clickable "open in workbench" references — and is the safety boundary:
// absolute paths, drive letters and `..` traversal must never resolve.
describe("fileRefLocation", () => {
  it("reads the cited line and column, ignoring line 0 and plain paths", () => {
    expect(fileRefLocation("src/app.tsx:42")).toEqual({ line: 42 });
    expect(fileRefLocation("src/app.tsx:42:7")).toEqual({ line: 42, column: 7 });
    expect(fileRefLocation("/repo/src/app%20x.tsx%3A3")).toEqual({ line: 3 });
    expect(fileRefLocation("src/app.tsx:42:0")).toEqual({ line: 42 });
    for (const value of ["src/app.tsx", "src/app.tsx:0", "src/app.tsx:", "%E0%A4%A"]) expect(fileRefLocation(value)).toBeUndefined();
  });
});

describe("fileRefPath", () => {
  it("recognizes home-relative paths without admitting another user's home or traversal", () => {
    expect(fileRefPath("~/notes/login.md")).toBeNull();
    expect(fileRefPath("~/notes/login.md", false, { allowHome: true })).toBe("~/notes/login.md");
    expect(fileRefPath("~someone/notes/login.md")).toBeNull();
    expect(fileRefPath("~/notes/../login.md")).toBeNull();
  });
  it("opens generated artifacts, including encoded spaces, without accepting traversal or URLs", () => {
    expect(fileRefPath(".context/local/artifacts/report/overview.png")).toBe(".context/local/artifacts/report/overview.png");
    expect(fileRefPath(".context/local/artifacts/Project%20report.pdf")).toBe(".context/local/artifacts/Project report.pdf");
    expect(fileRefPath("file:///workspace/Generated%20image.webp")).toBe("/workspace/Generated image.webp");
    for (const value of [".context/%2e%2e/secret.png", "file://other-host/report.png", "https://example.com/image.png", "data:image/png;base64,AA==", "a%00.png"]) {
      expect(fileRefPath(value)).toBeNull();
    }
  });
  it("accepts workspace-relative file paths", () => {
    for (const p of [
      "src/styles/variables.css",
      "ColorNodeCard.tsx",
      "ColorCanvas.tsx",
      "notes.md",
      "apps/desktop/electron/ipc/commands/files.ts",
      "files.test.ts",
      "package.json",
      "railway.json",
    ]) {
      expect(fileRefPath(p)).toBe(p);
    }
  });

  it("strips a :line[:col] suffix and a leading ./", () => {
    expect(fileRefPath("index.ts:1669")).toBe("index.ts");
    expect(fileRefPath("src/app.ts:12:4")).toBe("src/app.ts");
    expect(fileRefPath("./README.md")).toBe("README.md");
  });

  it("accepts absolute POSIX paths and file:// URLs (gated at open time)", () => {
    // Agents reference files absolutely too — these must read as file chips,
    // NOT external links that navigate the app to localhost/<abs-path>. The
    // workspace boundary is enforced when the file is opened, not here.
    expect(fileRefPath("/Users/dev/proj/src/app.ts")).toBe(
      "/Users/dev/proj/src/app.ts",
    );
    expect(fileRefPath("/Users/dev/ws/test.md:42")).toBe("/Users/dev/ws/test.md");
    expect(fileRefPath("file:///Users/dev/ws/test.md")).toBe(
      "/Users/dev/ws/test.md",
    );
  });

  it("leaves prose tags / identifiers / package names plain", () => {
    for (const t of [
      "needsAuth",
      "ready",
      "error",
      "mcp_auth",
      "js_reset",
      "js_add_node_module_dir",
      'serverStatus: "needsAuth"',
      "@hono/node-server",
      "@package.json", // a mention, not a path
      "e.g.",
      "a.b", // unknown extension
    ]) {
      expect(fileRefPath(t)).toBeNull();
    }
  });

  it("rejects traversal, non-file strings and URLs", () => {
    for (const t of [
      "/etc/passwd", // absolute, but no recognised extension
      "../secret.ts",
      "../../x.ts",
      "/a/b/../c.ts", // traversal inside an absolute path
      "C:\\windows\\system.ts",
      "https://example.com",
      "https://example.com/file.json", // a URL, even with an extension
      "",
      "   ",
    ]) {
      expect(fileRefPath(t)).toBeNull();
    }
  });
});
