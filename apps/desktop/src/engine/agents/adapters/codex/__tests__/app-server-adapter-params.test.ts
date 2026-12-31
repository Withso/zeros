// Wire-format regression guard for the codex app-server mode mapping.
//
// The two sandbox surfaces:
//   - `thread/start.sandbox` is a SandboxMode — a plain kebab-case
//     string (`"workspace-write"` / `"read-only"` / `"danger-full-access"`).
//   - `turn/start.sandboxPolicy` is a SandboxPolicy — an internally-
//     tagged map with camelCase variant names AND camelCase field
//     names (`{ "type": "workspaceWrite", "writableRoots": [...], ...}`).
// `modePolicyFor` returns BOTH so the adapter can feed each call site.
//
// The types live in `../app-server.ts`, which re-exports from
// `../generated/v2/*` — the latter is regenerated from upstream
// openai/codex on every build (see scripts/codegen-codex.mjs). If
// Codex bumps the protocol and these tests break, regenerate via
// `pnpm codegen:codex` first, then update the assertions to match
// the new shape — DON'T edit the wire format by hand.

import path from "node:path";

import { describe, expect, it } from "vitest";


import {
  buildThreadStartParams,
  codexAdditionalWritableRoots,
  codexTurnAuthority,
  codexEffortFromThreadSettings,
  fileChangePaths,
  mapCodexAdvertisedEffort,
  mapCodexEffortFromEnv,
  modePolicyFor,
  type CodexModeId,
} from "../app-server-adapter";

const MODES: CodexModeId[] = ["ask", "auto-edit", "full-access", "read-only"];

describe("modePolicyFor", () => {
  it("returns both sandboxMode (thread/start) and sandboxPolicy (turn/start)", () => {
    for (const mode of MODES) {
      const policy = modePolicyFor(mode);
      expect(policy).toHaveProperty("sandboxMode");
      expect(policy).toHaveProperty("sandboxPolicy");
      expect(policy.approvalPolicy).toBeDefined();
    }
  });

  it("emits kebab-case SandboxMode strings", () => {
    expect(modePolicyFor("ask").sandboxMode).toBe("workspace-write");
    expect(modePolicyFor("auto-edit").sandboxMode).toBe("workspace-write");
    expect(modePolicyFor("read-only").sandboxMode).toBe("read-only");
    expect(modePolicyFor("full-access").sandboxMode).toBe("danger-full-access");
  });

  it("emits internally-tagged SandboxPolicy with camelCase type + camelCase fields", () => {
    // v2/permissions.rs uses `#[serde(tag = "type", rename_all = "camelCase")]`.
    // Sending kebab-case here triggers `turn/start: Invalid request:
    // unknown variant 'workspace-write', expected one of
    // 'dangerFullAccess', 'readOnly', 'externalSandbox', 'workspaceWrite'`.
    const ask = modePolicyFor("ask").sandboxPolicy;
    expect(ask.type).toBe("workspaceWrite");
    expect(ask).toHaveProperty("writableRoots");
    expect(ask).toHaveProperty("networkAccess");
    expect(ask).toHaveProperty("excludeTmpdirEnvVar");
    expect(ask).toHaveProperty("excludeSlashTmp");

    expect(modePolicyFor("read-only").sandboxPolicy.type).toBe("readOnly");
    expect(modePolicyFor("full-access").sandboxPolicy.type).toBe(
      "dangerFullAccess",
    );
  });

  it("maps approval policies distinctly per mode and never uses deprecated on-failure", () => {
    // codex deprecated "on-failure" (per-turn warning); "untrusted" is the
    // real ask-before-everything policy, "on-request" the codex-CLI Auto
    // preset. ask and auto-edit must NOT collapse into the same policy.
    expect(modePolicyFor("ask").approvalPolicy).toBe("untrusted");
    expect(modePolicyFor("auto-edit").approvalPolicy).toBe("on-request");
    expect(modePolicyFor("full-access").approvalPolicy).toEqual({ granular: {
      sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true,
    } });
    for (const mode of MODES) {
      expect(modePolicyFor(mode).approvalPolicy).not.toBe("on-failure");
    }
  });
});

describe("buildThreadStartParams", () => {
  it.each(MODES)("keeps web search inherited and native permissions omitted for %s", mode => {
    const params = buildThreadStartParams("/tmp", undefined, mode);
    expect(params).not.toHaveProperty("config.web_search");
    expect(params).not.toHaveProperty("webSearch");
    expect(params).not.toHaveProperty("permissions");
    expect(params).toMatchObject({ sandbox: modePolicyFor(mode).sandboxMode, approvalPolicy: modePolicyFor(mode).approvalPolicy });
  });
  it("disables provider fallback when a qualification requires the exact model", () => {
    expect(buildThreadStartParams("/tmp", {
      OPENAI_MODEL: "gpt-5.6-sol", ZEROS_REQUIRE_EXACT_MODEL: "1",
    }, "ask")).toMatchObject({ model: "gpt-5.6-sol", allowProviderModelFallback: false });
    expect(() => buildThreadStartParams("/tmp", { ZEROS_REQUIRE_EXACT_MODEL: "1" }, "ask")).toThrow(/explicit model/i);
    expect(buildThreadStartParams("/tmp", { OPENAI_MODEL: "gpt-5.6-sol" }, "ask")).not.toHaveProperty("allowProviderModelFallback");
  });
  it("emits `sandbox` as a plain string mode (SandboxMode wire format)", () => {
    for (const mode of MODES) {
      const params = buildThreadStartParams("/tmp", undefined, mode);
      expect(params).toHaveProperty("sandbox");
      expect(typeof params.sandbox).toBe("string");
      expect(params).not.toHaveProperty("sandboxPolicy");
      expect(params.cwd).toBe("/tmp");
      expect(params.approvalPolicy).toBeDefined();
    }
  });

  it("includes model only when OPENAI_MODEL env is set", () => {
    expect(
      buildThreadStartParams("/tmp", undefined, "ask").model,
    ).toBeUndefined();
    expect(buildThreadStartParams("/tmp", {}, "ask").model).toBeUndefined();
    expect(
      buildThreadStartParams("/tmp", { OPENAI_MODEL: "gpt-5" }, "ask").model,
    ).toBe("gpt-5");
  });

  // Zeros' first-turn orientation rides the NATIVE instruction channel — and
  // it must be developerInstructions (layers on Codex's built-in system
  // prompt), never baseInstructions (which would REPLACE the whole persona).
  it("maps systemInstruction → developerInstructions, never baseInstructions", () => {
    const params = buildThreadStartParams(
      "/tmp",
      undefined,
      "ask",
      "You are working inside Zeros…",
    );
    expect(params.developerInstructions).toBe("You are working inside Zeros…");
    expect(params).not.toHaveProperty("baseInstructions");
  });

  it("omits developerInstructions when no systemInstruction is given", () => {
    expect(buildThreadStartParams("/tmp", undefined, "ask")).not.toHaveProperty(
      "developerInstructions",
    );
    expect(
      buildThreadStartParams("/tmp", undefined, "ask", ""),
    ).not.toHaveProperty("developerInstructions");
  });

  it.each(MODES)(
    "keeps the native %s permission posture when Design is recognized",
    (mode) => {
      const workspaceRoot = path.resolve("/tmp/zeros-contained");
      const params = buildThreadStartParams(workspaceRoot, undefined, mode);

      expect(params.sandbox).toBe(modePolicyFor(mode).sandboxMode);
      expect(params).not.toHaveProperty("permissions");
      expect(params).not.toHaveProperty("runtimeWorkspaceRoots");
    },
  );

  it("turns every built-in browser and computer-use plugin off", () => {
    const params = buildThreadStartParams("/tmp", undefined, "ask");

    expect(params.config).toEqual({
      "plugins.browser@openai-bundled.enabled": false,
      "plugins.chrome@openai-bundled.enabled": false,
      "plugins.computer-use@openai-bundled.enabled": false,
      "plugins.unified-computer-use@openai-bundled.enabled": false,
    });
    expect(params).not.toHaveProperty("dynamicTools");
  });

  it("keeps the plugin gates over native MCP disables", () => {
    const params = buildThreadStartParams("/tmp", undefined, "ask", undefined, {
      mcp_servers: { notes: { enabled: false, command: "zeros-disabled-mcp-server" } },
      "plugins.browser@openai-bundled.enabled": true,
    });

    expect(params.config).toMatchObject({
      mcp_servers: { notes: { enabled: false } },
      "plugins.browser@openai-bundled.enabled": false,
    });
  });
});

describe("uniform execution-boundary turn authority", () => {
  const workspaceRoot = path.resolve("/tmp/zeros-contained-turn");

  it.each(MODES)(
    "keeps the normal %s per-turn sandbox on every native Code path",
    (mode) => {
      const sandboxPolicy = modePolicyFor(mode).sandboxPolicy;

      expect(codexTurnAuthority(sandboxPolicy)).toEqual({ sandboxPolicy });
    },
  );

  it("ignores the retired isolation-context courier when resolving /add-dir roots", () => {
    const contextRoot = path.resolve("/tmp/zeros-context/design/abc");
    const writableRoot = path.resolve("/tmp/zeros-linked-api");
    const roots = codexAdditionalWritableRoots(
      {
        ZEROS_ADDITIONAL_DIRS: JSON.stringify([
          writableRoot,
          contextRoot,
          "relative",
        ]),
        ZEROS_ISOLATION_CONTEXT_DIRS: JSON.stringify([contextRoot]),
      },
      workspaceRoot,
    );

    expect(roots).toEqual([writableRoot, contextRoot]);
    expect(
      codexTurnAuthority(modePolicyFor("auto-edit").sandboxPolicy, roots),
    ).toMatchObject({
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: [writableRoot, contextRoot],
      },
    });
    expect(
      codexTurnAuthority(modePolicyFor("read-only").sandboxPolicy, roots),
    ).toEqual({ sandboxPolicy: modePolicyFor("read-only").sandboxPolicy });
  });
});

describe("fileChangePaths", () => {
  // The adapter caches these off streamed fileChange items so a later
  // approval (whose params carry only the itemId) can show the file count.
  it("collects every change's path, preserving order", () => {
    expect(
      fileChangePaths({
        type: "fileChange",
        changes: [{ path: "src/a.ts" }, { path: "src/b.ts" }],
      }),
    ).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("skips changes with a missing or blank path", () => {
    expect(
      fileChangePaths({
        changes: [{ path: "a.ts" }, {}, { path: "  " }, { path: "b.ts" }],
      }),
    ).toEqual(["a.ts", "b.ts"]);
  });

  it("returns [] when changes is absent or not an array", () => {
    expect(fileChangePaths({ type: "fileChange" })).toEqual([]);
    expect(fileChangePaths({ changes: "nope" })).toEqual([]);
    expect(fileChangePaths(null)).toEqual([]);
  });
});

describe("Codex Ultra effort synchronization", () => {
  it("sends the composer Ultra value as Codex's native ultra effort", () => {
    expect(mapCodexEffortFromEnv("ultracode")).toBe("ultra");
  });

  it("preserves Codex's native max tier exactly", () => {
    // GPT-5.6 advertises and accepts `max`. Downgrading it to `xhigh` makes the
    // provider's thread/settings update overwrite the user's Max selection in
    // the composer with Extra High after the first send.
    expect(mapCodexEffortFromEnv("max")).toBe("max");
    expect(mapCodexEffortFromEnv("MAX ")).toBe("max");
  });

  it("passes the tiers Codex really has through verbatim", () => {
    expect(mapCodexEffortFromEnv("minimal")).toBe("minimal");
    expect(mapCodexEffortFromEnv("low")).toBe("low");
    expect(mapCodexEffortFromEnv("medium")).toBe("medium");
    expect(mapCodexEffortFromEnv("high")).toBe("high");
    expect(mapCodexEffortFromEnv("xhigh")).toBe("xhigh");
    expect(mapCodexEffortFromEnv("ultra")).toBe("ultra");
    // Unknown / empty stays unset so Codex picks its own default.
    expect(mapCodexEffortFromEnv("turbo")).toBeUndefined();
    expect(mapCodexEffortFromEnv(undefined)).toBeUndefined();
  });

  it("normalizes Codex's advertised ultra tier into the existing composer token", () => {
    expect(mapCodexAdvertisedEffort("ultra")).toBe("ultracode");
    expect(mapCodexAdvertisedEffort("xhigh")).toBe("xhigh");
    expect(mapCodexAdvertisedEffort("minimal")).toBeUndefined();
  });

  it("round-trips GPT-6.3 Astra's persistent tier verbatim", () => {
    expect(mapCodexEffortFromEnv("persistent")).toBe("persistent");
    expect(mapCodexAdvertisedEffort("persistent")).toBe("persistent");
    expect(codexEffortFromThreadSettings({ threadId: "t", threadSettings: { effort: "persistent" } }, "t")).toBe("persistent");
  });

  it("accepts settings updates only for the exact parent thread", () => {
    const params = {
      threadId: "thread-parent",
      threadSettings: { effort: "ultra" },
    };
    expect(codexEffortFromThreadSettings(params, "thread-parent")).toBe(
      "ultracode",
    );
    expect(codexEffortFromThreadSettings(params, "thread-helper")).toBeNull();
  });
});
