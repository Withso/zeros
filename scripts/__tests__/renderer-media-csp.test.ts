import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { diagramFrameHtml } from "../../apps/desktop/src/renderer/shared/visualize/diagram-frame";
import { visualizationHtml } from "../../apps/desktop/src/renderer/shared/visualize/html";
import { describe, expect, it } from "vitest";
import { buildElectronRendererCsp } from "../../vite.config";

describe("packaged file preview policy", () => {
  it("allows only bundled visualization scripts in an inherited srcdoc policy", async () => {
    const policy = buildElectronRendererCsp("").split("; ").find(rule => rule.startsWith("script-src"))!;
    expect(policy).not.toContain("unsafe-inline");
    const html = await visualizationHtml({
      version: 1, title: "Kit", columns: ["x", "y"], rows: [["A", 1]],
      blocks: [
        { kind: "chart", chart: "bar", x: "x", y: ["y"], title: "Chart" },
        { kind: "mermaid", source: "flowchart LR\nA --> B" },
      ],
    }, true) + await diagramFrameHtml();
    const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(6);
    for (const [, body] of scripts) {
      const hash = createHash("sha256").update(body.replace(/\r\n?/g, "\n")).digest("base64");
      expect(policy).toContain("'sha256-" + hash + "'");
    }
  });

  it("permits native media sources without enabling executable embeds", () => {
    const directives = new Map(
      buildElectronRendererCsp("")
        .split("; ")
        .map((value) => {
          const [name, ...sources] = value.split(" ");
          return [name, sources];
        }),
    );
    expect(directives.get("img-src")).toContain("zeros-media:");
    const mediaSources = [
      "'self'", "blob:", "data:", "zeros-media:",
      "https://github.com/user-attachments/assets/",
      "https://github-production-user-asset-6210df.s3.amazonaws.com",
    ];
    expect(directives.get("media-src")).toEqual(mediaSources);
    const electronMain = readFileSync(new URL("../../apps/desktop/electron/main.ts", import.meta.url), "utf8");
    expect(electronMain.match(/"media-src ([^"]+)"/)?.[1]?.split(" ")).toEqual(mediaSources);
    expect(directives.get("object-src")).toEqual(["'none'"]);
    expect(directives.get("script-src")).not.toContain("zeros-media:");
  });
});
