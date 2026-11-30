import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildElectronRendererCsp } from "../../vite.config";

describe("packaged file preview policy", () => {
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
