// The controller test driver, its sealers and the host fixture helper are development tools: no shipped
// entry reaches them. Checked on the entries named below: the Electron main and
// preloads (apps/desktop/electron/tsup.config.ts) and the `zeros` launcher
// (tsup.config.ts and scripts/build-sidecar.mjs, both from cli.ts).

import { readFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const REPO = path.resolve(__dirname, "../../../../..");
const ELECTRON_ENTRIES = [
  "apps/desktop/electron/main.ts",
  "apps/desktop/electron/preload.ts",
  "apps/desktop/electron/agent-control-preload.ts",
  "apps/desktop/electron/design-recorder-host.ts",
];
const LAUNCHER_ENTRY = "apps/desktop/src/cli.ts";

describe("the controller test driver stays out of every shipped build", () => {
  it("is named by no build entry", () => {
    const electron = readFileSync(path.join(REPO, "apps/desktop/electron/tsup.config.ts"), "utf8");
    for (const entry of ELECTRON_ENTRIES) expect(electron).toContain(`"${entry}"`);
    expect(readFileSync(path.join(REPO, "tsup.config.ts"), "utf8")).toContain(`"${LAUNCHER_ENTRY}"`);
    expect(readFileSync(path.join(REPO, "scripts/build-sidecar.mjs"), "utf8")).toContain(`"${LAUNCHER_ENTRY}"`);
    for (const config of ["apps/desktop/electron/tsup.config.ts", "tsup.config.ts", "scripts/build-sidecar.mjs"])
      expect(readFileSync(path.join(REPO, config), "utf8")).not.toMatch(/remote-hosts\/driver|fixture-entry/);
  });

  it("is in no shipped entry's import graph, which does reach the controller it drives", async () => {
    const result = await build({
      absWorkingDir: REPO,
      entryPoints: [...ELECTRON_ENTRIES, LAUNCHER_ENTRY],
      bundle: true, write: false, metafile: true, platform: "node", packages: "external", format: "cjs",
      outdir: path.join(REPO, "node_modules/.cache/driver-packaging"), logLevel: "silent",
    });
    const inputs = Object.keys(result.metafile.inputs);
    expect(inputs).toContain("apps/desktop/electron/remote-hosts/controller.ts");
    expect(inputs.filter(input => input.includes("remote-hosts/driver/") || input.endsWith("remote-hosts/host-install.ts") || input.endsWith("engine/host/fixture-entry.ts") || input.endsWith("engine/host/dev-claude.ts"))).toEqual([]);
    expect(inputs.filter(input => input.includes("remote-hosts/__tests__/"))).toEqual([]);
    expect(inputs.filter(input => /\/(?:controller-relay|controller-invitations|relay-(?:carrier|connector|ingress|sockets|target))\.ts$/.test(input))).toEqual([]);
  }, 120_000);
});
