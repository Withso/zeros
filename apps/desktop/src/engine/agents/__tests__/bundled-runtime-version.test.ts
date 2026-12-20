// Guards the bundled-runtime version path (registry.bundledRuntimeVersion + the
// gateway's listAgents short-circuit). Claude + Codex run a CLI shipped INSIDE
// the app — the Agent SDK's pinned claude-code and the @openai/codex dep — so
// their reported "installed version" must come from the bundled package manifest,
// NOT the user's global `<cli> --version` (which only matters for sign-in via
// Terminal). Agents whose runtime IS the user's global CLI return null, which is
// what makes the gateway fall through to probeCliCompatibility instead of
// short-circuiting. Regressions here silently mis-report the Providers UI +
// version-compat signal, so pin the contract.

import { describe, expect, it } from "vitest";

import { bundledRuntimeVersion, cloudAgentManifest, findAgent, toBridgeAgents } from "../registry";

const SEMVER = /^\d+\.\d+\.\d+/;

describe("bundledRuntimeVersion", () => {
  it("lists Antigravity locally and preserves the cloud inventory", () => {
    expect(findAgent("antigravity")).toMatchObject({
      id: "antigravity",
      loginCommand: { args: ["acp", "--login"] },
      managedAcp: { id: "antigravity" },
    });
    const overrides = new Map([["antigravity", "/opt/antigravity/agy"]]);
    expect(toBridgeAgents(new Set(), new Set(["antigravity"]), undefined, undefined, overrides)).toContainEqual(expect.objectContaining({
      id: "antigravity",
      name: "Antigravity",
      authenticated: true,
      installed: true,
    }));
    expect(cloudAgentManifest().map(row => row.id)).toEqual(["claude", "codex", "cursor"]);
  });

  it("reports the actual bundled Claude CLI in public cloud inventory without authentication discovery", () => {
    const agent = cloudAgentManifest().find(row => row.id === "claude")!;
    expect(agent.installedVersion).toBe(bundledRuntimeVersion("claude"));
    expect(agent).not.toHaveProperty("authenticated");
    expect(agent).not.toHaveProperty("account");
  });
  it("reports the bundled CLI semver for Claude (the Agent SDK's pinned claude-code)", () => {
    const v = bundledRuntimeVersion("claude");
    expect(v).not.toBeNull();
    expect(v).toMatch(SEMVER);
  });

  it("reports the bundled CLI semver for Codex (the @openai/codex dep)", () => {
    const v = bundledRuntimeVersion("codex");
    expect(v).not.toBeNull();
    expect(v).toMatch(SEMVER);
  });

  it("reports the bundled @cursor/sdk version for cursor, not a global cursor-agent", () => {
    // Cursor runs the bundled SDK, so Settings and About show its version.
    const v = bundledRuntimeVersion("cursor");
    expect(v).not.toBeNull();
    expect(v).toMatch(SEMVER);
    expect(cloudAgentManifest().find(row => row.id === "cursor")?.installedVersion).toBe(v);
  });

  it("returns null for an unknown agent id", () => {
    expect(bundledRuntimeVersion("definitely-not-an-agent")).toBeNull();
  });
});
