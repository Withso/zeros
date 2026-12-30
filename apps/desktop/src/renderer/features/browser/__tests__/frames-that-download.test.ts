import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** Every frame the app makes, by file, with its `sandbox`. A page in a frame
 * can download only with `allow-downloads`, or without a sandbox. Main asks
 * the person for downloads of Browser tabs; the app's own Save buttons run in
 * the app's own frame. So a new frame that can download needs a place in
 * electron/browser/tab-downloads.ts before it is added here. */
const FRAMES: Record<string, string[]> = {
  "features/agent/renderers/visualization-card.tsx": ["allow-scripts", "allow-scripts"],
  "features/browser/browser-variant-frame.tsx": [""],
  "features/design-workspace/design-agent-drafts.tsx": [""],
  "features/design-workspace/design-canvas-live-page.tsx": ["allow-same-origin allow-scripts allow-forms allow-popups allow-modals"],
  "features/design-workspace/design-code-place.ts": ["no sandbox, no page"],
  "features/design-workspace/design-frame-runtime-iframe.tsx": ["allow-scripts"],
  "features/design-workspace/design-frame-source-surface.tsx": ["allow-scripts"],
  "features/design-workspace/design-source-preview.ts": ["allow-scripts"],
  "features/design-workspace/design-system-view.tsx": ["", ""],
  "shared/visualize/diagrams.ts": ["allow-scripts"],
  "shell/workbench/tabs/browser-tab.tsx": ["DOWNLOADS"],
  "shell/workbench/tabs/file-word-preview.tsx": [""],
  "shell/workbench/tabs/html-file-frame.tsx": ["allow-scripts "],
};

const FRAME_TAG = /^(iframe|webview|embed|object|frame)$/;

/** A `sandbox` that is no plain text counts by the texts in it. */
function sandboxText(node: ts.Node, source: ts.SourceFile): string {
  const texts: string[] = [];
  const visit = (child: ts.Node) => {
    if (ts.isStringLiteralLike(child)) texts.push(child.text);
    ts.forEachChild(child, visit);
  };
  visit(node);
  if (texts.length === 0) throw new Error(`Can't read the sandbox in ${source.fileName}: ${node.getText(source)}`);
  const text = texts.join(" ");
  return text.includes("allow-downloads") ? "DOWNLOADS" : text;
}

function framesIn(file: string, text: string): string[] {
  if (!/iframe|webview|embed|object|frame/.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const frames: string[] = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && FRAME_TAG.test(node.tagName.getText(source))) {
      const sandbox = node.attributes.properties.find(
        (attribute): attribute is ts.JsxAttribute => ts.isJsxAttribute(attribute) && attribute.name.getText(source) === "sandbox",
      );
      frames.push(sandbox?.initializer ? sandboxText(sandbox.initializer, source) : "NO SANDBOX");
    }
    if (ts.isCallExpression(node) && /(^|\.)createElement$/.test(node.expression.getText(source))) {
      const tag = node.arguments[0];
      if (tag && ts.isStringLiteralLike(tag) && FRAME_TAG.test(tag.text)) {
        const sandbox = /setAttribute\("sandbox", ("[^"]*")\)/.exec(text)?.[1];
        const hasPage = /\.(src|srcdoc)\s*=|setAttribute\("(src|srcdoc)"/.test(text);
        frames.push(sandbox ? (JSON.parse(sandbox) as string) : hasPage ? "NO SANDBOX" : "no sandbox, no page");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return frames;
}

describe("frames of the app window", () => {
  it("lets no page download outside a Browser tab", () => {
    const files = readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.tsx?$/.test(file) && !/(^|\/)(__tests__|harnesses)\//.test(file))
      .sort();
    expect(files.length).toBeGreaterThan(500);
    const found = files
      .map((file) => [file, framesIn(file, readFileSync(`${root}${file}`, "utf8"))] as const)
      .filter(([, frames]) => frames.length > 0);
    expect(Object.fromEntries(found)).toEqual(FRAMES);
  });

  it("notices a frame that could", () => {
    expect(framesIn("a.tsx", `const a = <iframe src={x} />;`)).toEqual(["NO SANDBOX"]);
    expect(framesIn("a.tsx", `const a = <iframe sandbox={open ? "allow-scripts allow-downloads" : ""} />;`)).toEqual(["DOWNLOADS"]);
    expect(framesIn("a.ts", `const a = document.createElement("iframe"); a.src = x;`)).toEqual(["NO SANDBOX"]);
  });
});
