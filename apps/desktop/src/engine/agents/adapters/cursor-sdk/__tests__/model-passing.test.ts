// Locks two Cursor model fixes:
//  1. "Local SDK agents require an explicit `model`" — the SDK resolves a
//     run's model as `sendOptions.model ?? agent._model`; a resumed agent's
//     `_model` can be undefined, so the adapter MUST pass `model` on BOTH
//     `Agent.resume` and `agent.send`.
//  2. "Cannot use this model: composer-2-fast. Available models: …" — the old
//     default `composer-2-fast` isn't in current accounts' catalogs. The
//     default is now `composer-2.5`, and any pick is validated against the
//     live `Cursor.models.list()` catalog (resolveValidModelId) before spawn.

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { applyUpdate, type AgentMessage } from "@zeros/protocol/agent-messages";

import {
  CursorSdkAdapter,
  CURSOR_FALLBACK_MODELS,
  cursorRegistrySettingsLadder,
  cursorSelectionSettings,
  isCursorRegistrySettingsRejection,
  resolveCursorModelId,
  resolveValidModelId,
  applyCursorReasoning,
  isCursorModelGatedError,
  cursorAdvertisedModel,
  cursorModelStateFingerprint,
  cursorRipgrepPathFromEnvironment,
  parseCursorAdditionalDirs,
} from "../adapter";
import type { AgentAdapterContext, ContentBlock } from "../../../types";
import { ACCOUNT_MODEL_TTL_MS } from "../../shared/account-model-discovery";
import { modelChoicesFor } from "../../../../local-orchestration/spawn-settings";
import { modelsForAgent } from "../../../../../renderer/features/agent/model-catalog";

const {
  createSpy,
  resumeSpy,
  sendSpy,
  listSpy,
  modelsListSpy,
  storeGetSpy,
  usageSpy,
} = vi.hoisted(() => ({
  createSpy: vi.fn(),
  resumeSpy: vi.fn(),
  sendSpy: vi.fn(),
  listSpy: vi.fn(),
  modelsListSpy: vi.fn(),
  storeGetSpy: vi.fn(),
  usageSpy: vi.fn(),
}));

vi.mock("@cursor/sdk", () => ({
  Agent: { create: createSpy, resume: resumeSpy, list: listSpy },
  Cursor: { models: { list: modelsListSpy } },
  // The REAL @cursor/sdk surface: a JsonlLocalAgentStore constructor plus
  // getDefaultSdkStateRoot. Mocking a `LocalAgentStore.open` namespace (as this
  // did) rubber-stamped a name the package has never exported, so the in-process
  // store path looked covered while it could not work at all.
  JsonlLocalAgentStore: class {
    runs = { get: storeGetSpy };
    constructor(readonly rootDir: string) {}
  },
  getDefaultSdkStateRoot: (workspaceRef: string) =>
    `/state-root${workspaceRef}`,
}));

let runSeq = 0;
const makeRun = (status = "finished") => ({
  id: `run-${++runSeq}`,
  stream: async function* (): AsyncGenerator<unknown, void> {
    /* no streamed events — turn ends cleanly via wait() */
  },
  wait: async () => ({ status }),
  cancel: async () => {},
});

const fakeAgent = {
  agentId: "agent-xyz",
  send: sendSpy,
  getUsage: usageSpy,
  close: () => {},
};

const EMPTY_AGENT_USAGE = {
  usage: {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
  },
  cost: { rawCostCents: 0, chargedCents: 0 },
  runs: [],
};

function makeCtx(): AgentAdapterContext {
  return {
    projectRoot: "/tmp/proj",
    mcpServers: [],
    sessionDirRoot: "/tmp/proj/.sessions",
    emit: {
      onSessionUpdate: () => {},
      onPermissionRequest: () => {},
      onQuestionRequest: () => {},
      onAgentStderr: () => {},
      onAgentExit: () => {},
    },
  };
}

beforeAll(() => {
  process.env.CURSOR_RIPGREP_PATH = "/usr/bin/rg"; // short-circuit ensureRipgrep
});

beforeEach(() => {
  delete process.env.CURSOR_API_KEY; // avoid initialize()'s background discovery
  createSpy.mockReset().mockResolvedValue(fakeAgent);
  resumeSpy.mockReset().mockResolvedValue(fakeAgent);
  sendSpy.mockReset().mockImplementation(async () => makeRun());
  listSpy.mockReset().mockResolvedValue({ items: [] });
  // Default: no catalog discovered → adapter uses the static default and
  // trusts picks (the SDK still validates server-side).
  modelsListSpy.mockReset().mockRejectedValue(new Error("catalog unavailable"));
  storeGetSpy.mockReset().mockResolvedValue(null);
  usageSpy.mockReset().mockResolvedValue(EMPTY_AGENT_USAGE);
  runSeq = 0;
});
afterEach(() => { vi.restoreAllMocks(); });

const TEXT: ContentBlock[] = [{ type: "text", text: "hi" } as ContentBlock];

describe("Cursor account catalog freshness", () => {
  it("expires a hung discovery flight and ignores its late answer after retry", async () => {
    vi.useFakeTimers();
    let late!: (models: unknown[]) => void;
    modelsListSpy.mockImplementationOnce(() => new Promise(resolve => { late = resolve; }))
      .mockResolvedValue([{ id: "composer-2.5" }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } });
      expect(createSpy).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(20_000);
      await adapter.initialize();
      expect(modelsListSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30_000);
      await adapter.initialize();
      await vi.waitFor(() => expect(modelsListSpy).toHaveBeenCalledTimes(2));
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.[0]?.value).toBe("composer-2.5"));
      late([{ id: "stale-model" }]);
      await vi.advanceTimersByTimeAsync(0);
      expect((await adapter.initialize())._meta?.models?.[0]?.value).toBe("composer-2.5");
    } finally { await adapter.dispose(); vi.useRealTimers(); }
  });
  it("refreshes once after 15 minutes through a live session and retains the confirmed snapshot", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    modelsListSpy.mockResolvedValue([{ id: "composer-2.5" }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.[0]?.value).toBe("composer-2.5"));
      let release!: (models: unknown[]) => void;
      modelsListSpy.mockImplementation(() => new Promise(resolve => { release = resolve; }));
      now = 15 * 60 * 1_000;
      await Promise.all([adapter.initialize(), adapter.initialize()]);
      await vi.waitFor(() => expect(modelsListSpy).toHaveBeenCalledTimes(2));
      expect((await adapter.initialize())._meta?.models?.[0]?.value).toBe("composer-2.5");
      release([{ id: "grok-4.6" }]);
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.[0]?.value).toBe("grok-4.6"));
      expect(modelsListSpy).toHaveBeenCalledTimes(2);
      expect(createSpy).toHaveBeenCalledTimes(1);
    } finally { await adapter.dispose(); }
  });

  it("replaces a populated list with an empty answer after expiry", async () => {
    let now = 0;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    modelsListSpy.mockResolvedValue([{ id: "composer-2.5" }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.length).toBe(1));
      now = 15 * 60 * 1_000;
      modelsListSpy.mockResolvedValue([]);
      await vi.waitFor(async () => expect((await adapter.initialize())._meta).toMatchObject({ models: [], modelsAccountScoped: true }));
      await adapter.initialize();
      expect(modelsListSpy).toHaveBeenCalledTimes(2);
    } finally { await adapter.dispose(); }
  });

  it("drops a local account snapshot immediately when credentials change before another session starts", async () => {
    let account = "a";
    modelsListSpy.mockResolvedValue([{ id: "composer-2.5" }]);
    const adapter = new CursorSdkAdapter({ ...makeCtx(), authenticationContext: () => account });
    try {
      await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_a" } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.length).toBe(1));
      account = "b";
      expect((await adapter.initialize())._meta?.models).toBeUndefined();
      expect(modelsListSpy).toHaveBeenCalledTimes(1);
      expect(createSpy).toHaveBeenCalledTimes(1);
    } finally { await adapter.dispose(); }
  });
});

describe("cursorModelStateFingerprint (pure)", () => {
  it("uses the process salt when pseudonymizing account credentials", async () => {
    const firstProcessSalt = new Uint8Array(32).fill(0x11);
    const secondProcessSalt = new Uint8Array(32).fill(0x22);
    const apiKey = "key_account_a";

    const fingerprint = await cursorModelStateFingerprint(
      apiKey,
      firstProcessSalt,
    );

    expect(fingerprint).toBe(
      await cursorModelStateFingerprint(apiKey, firstProcessSalt),
    );
    expect(fingerprint).not.toBe(
      await cursorModelStateFingerprint(apiKey, secondProcessSalt),
    );
    expect(fingerprint).not.toBe(
      await cursorModelStateFingerprint("key_account_b", firstProcessSalt),
    );
  });
});

describe("cursorRipgrepPathFromEnvironment (packaged host)", () => {
  it("uses the neutral product binary before the legacy courier", () => {
    expect(cursorRipgrepPathFromEnvironment({
      ZEROS_RIPGREP_PATH: "/Applications/Zeros.app/Resources/rg",
      ZEROS_ZSR_RIPGREP_PATH: "/old/rg",
    })).toBe("/Applications/Zeros.app/Resources/rg");
  });

  it("keeps explicit Local search bytes and refuses relative neutral courier paths", () => {
    expect(cursorRipgrepPathFromEnvironment({ CURSOR_RIPGREP_PATH: "/custom/rg", ZEROS_RIPGREP_PATH: "/product/rg" })).toBe("/custom/rg");
    expect(cursorRipgrepPathFromEnvironment({ ZEROS_RIPGREP_PATH: "relative-rg" })).toBeNull();
  });

  it("reads the previous staged binary name when Cursor has no separate path", () => {
    expect(
      cursorRipgrepPathFromEnvironment({
        ZEROS_ZSR_RIPGREP_PATH: "/Applications/Zeros.app/Resources/zsr-rg",
      }),
    ).toBe("/Applications/Zeros.app/Resources/zsr-rg");
  });

  it("keeps an explicit Cursor path and rejects a relative staged path", () => {
    expect(
      cursorRipgrepPathFromEnvironment({
        CURSOR_RIPGREP_PATH: "/custom/rg",
        ZEROS_ZSR_RIPGREP_PATH: "/staged/rg",
      }),
    ).toBe("/custom/rg");
    expect(
      cursorRipgrepPathFromEnvironment({ ZEROS_ZSR_RIPGREP_PATH: "zsr-rg" }),
    ).toBeNull();
  });
});

describe("resolveValidModelId (pure)", () => {
  it("trusts the id when the catalog is undiscovered (null)", () => {
    expect(resolveValidModelId("composer-2-fast", null)).toBe(
      "composer-2-fast",
    );
  });
  it("keeps a valid id", () => {
    expect(
      resolveValidModelId(
        "composer-2",
        new Set(["composer-2.5", "composer-2"]),
      ),
    ).toBe("composer-2");
  });
  it("falls back off a stale id to the preferred concrete model", () => {
    expect(
      resolveValidModelId(
        "composer-2-fast",
        new Set(["composer-2.5", "composer-2", "gpt-5.5"]),
      ),
    ).toBe("composer-2.5");
  });
  it("substitutes only the catalog's curated fallbacks, in catalog order", () => {
    // `composer-2` and `composer-9` are real account models but not curated
    // rows: a stale pick must never land on a model the picker doesn't offer.
    expect(resolveValidModelId("bogus", new Set(["composer-9", "composer-2", "gpt-5.5"]))).toBe("bogus");
    expect(resolveValidModelId("bogus", new Set(["composer-2", "default"]))).toBe("default");
    expect(resolveValidModelId("bogus", new Set(["default", "composer-2.5"]))).toBe("composer-2.5");
    expect(CURSOR_FALLBACK_MODELS).toEqual(["composer-2.5", "default"]);
  });

  it("defaults an absent pick to a curated model", () => {
    expect(resolveCursorModelId(undefined)).toBe("composer-2.5");
  });
});

describe("cursorRegistrySettingsLadder (pure)", () => {
  const GROK = {
    id: "grok-4.7",
    parameters: [
      { id: "context", values: [{ value: "256k" }, { value: "500k" }] },
      { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"].map((value) => ({ value })) },
      { id: "fast", values: [{ value: "false" }, { value: "true" }] },
    ],
    variants: [
      { displayName: "Grok 4.7 High Fast", isDefault: true, params: [
        { id: "context", value: "500k" }, { id: "reasoning_effort", value: "high" }, { id: "fast", value: "true" },
      ] },
      { displayName: "Grok 4.7 Extra High Fast", params: [
        { id: "context", value: "500k" }, { id: "reasoning_effort", value: "xhigh" }, { id: "fast", value: "true" },
      ] },
    ],
  };
  const requested = { id: "grok-4.7", params: [
    { id: "context", value: "500k" }, { id: "reasoning_effort", value: "xhigh" }, { id: "fast", value: "false" },
  ] };

  it("tries the closest advertised variant, the default variant, then Cursor's own defaults", () => {
    expect(cursorRegistrySettingsLadder(requested, GROK, "xhigh", false)).toEqual([
      { id: "grok-4.7", params: GROK.variants[1].params },
      { id: "grok-4.7", params: GROK.variants[0].params },
      { id: "grok-4.7" },
    ]);
  });

  it("never repeats the requested settings and never invents a parameter", () => {
    // The requested settings already are the closest and default variant.
    const ladder = cursorRegistrySettingsLadder(
      { id: "grok-4.7", params: GROK.variants[0].params }, GROK, "high", true);
    expect(ladder).toEqual([{ id: "grok-4.7" }]);
    expect(cursorRegistrySettingsLadder({ id: "grok-4.7" }, { id: "grok-4.7", parameters: [] }, "xhigh", false)).toEqual([]);
  });

  it("summarizes the effort and Fast a selection actually runs", () => {
    expect(cursorSelectionSettings(requested)).toEqual({ effort: "xhigh", fast: false });
    expect(cursorSelectionSettings({ id: "grok-4.7", params: [{ id: "reasoning_effort", value: "extra-high" }] }))
      .toEqual({ effort: "xhigh", fast: null });
    expect(cursorSelectionSettings({ id: "grok-4.7" })).toEqual({ effort: null, fast: null });
  });

  it("recognizes Cursor's registry settings rejection separately from model access", () => {
    expect(isCursorRegistrySettingsRejection('AI Model Not Found Invalid parameters for registry model: "grok-4.7"')).toBe(true);
    expect(isCursorRegistrySettingsRejection("Cannot use this model: grok-4.7. Available models: default.")).toBe(false);
  });
});

describe("cursorAdvertisedModel capability presence", () => {
  it("does not advertise a parameterized registry model without its executable schema", () => {
    expect(cursorAdvertisedModel({ id: "grok-4.7" })).toMatchObject({ selectable: false });
    expect(cursorAdvertisedModel({ id: "composer-2.5" })).toMatchObject({ selectable: true });
  });

  it("treats an explicitly empty registry schema as no effort or Fast controls", () => {
    expect(cursorAdvertisedModel({ id: "grok-4.7", parameters: [] })).toMatchObject({
      effortLevels: [],
      supportsFast: false,
    });
  });

  it("preserves an explicit empty live effort definition", () => {
    expect(
      cursorAdvertisedModel({
        id: "grok-4.6",
        displayName: "Cursor Grok 4.6",
        parameters: [{ id: "effort", values: [] }],
      }),
    ).toMatchObject({ effortLevels: [] });
  });

  it("omits effortLevels only when live discovery has no effort answer", () => {
    expect(
      cursorAdvertisedModel({
        id: "grok-4.6",
        displayName: "Cursor Grok 4.6",
      }),
    ).not.toHaveProperty("effortLevels");
  });
});

describe("CursorSdkAdapter — provider-neutral initialization", () => {
  it("does not start SDK work merely because the engine inherited a key", async () => {
    process.env.CURSOR_API_KEY = "key_must_remain_idle";
    const adapter = new CursorSdkAdapter(makeCtx());

    await adapter.initialize();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(modelsListSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });
});

describe("applyCursorReasoning (pure) — Effort/Fast pills swap to a variant id", () => {
  // Cursor bakes reasoning + speed into the MODEL ID (no separate SDK field),
  // so the composer's Effort/Fast pills can only take effect by swapping to a
  // concrete variant the account offers. This helper is SPECULATIVE + safe: it
  // can only ever return the base id or a variant proven to be in `available`.
  it("returns the base UNCHANGED when the catalog is undiscovered (null)", () => {
    // Can't prove any variant exists → never risk an unoffered id.
    expect(applyCursorReasoning("grok-4.5", "high", true, null)).toBe(
      "grok-4.5",
    );
  });

  it("returns the base UNCHANGED when nothing in the catalog matches a candidate", () => {
    expect(
      applyCursorReasoning(
        "grok-4.5",
        "high",
        true,
        new Set(["grok-4.5", "composer-2.5"]),
      ),
    ).toBe("grok-4.5");
  });

  it("never STACKS reasoning suffixes onto an id that already encodes them", () => {
    // The model-selection rule allows an explicit different level to
    // RE-TARGETS a level-suffixed base (see the retarget test below). What
    // must still never happen is stacking a second suffix or synthesizing an
    // unoffered id.
    // Same level requested → nothing to change.
    expect(
      applyCursorReasoning(
        "grok-4.5-thinking-high",
        "high",
        false,
        new Set([
          "grok-4.5-thinking-high",
          "grok-4.5-thinking-high-thinking-high",
        ]),
      ),
    ).toBe("grok-4.5-thinking-high");
    // A different level with NO matching id in the catalog → stays put.
    expect(
      applyCursorReasoning(
        "grok-4.5-thinking-high",
        "low",
        false,
        new Set(["grok-4.5-thinking-high"]),
      ),
    ).toBe("grok-4.5-thinking-high");
    // A -fast base never gains a second -fast.
    expect(
      applyCursorReasoning(
        "composer-2.5-fast",
        undefined,
        true,
        new Set(["composer-2.5-fast-fast"]),
      ),
    ).toBe("composer-2.5-fast");
    // A level-suffixed base with fast on but NO fast twin in the catalog
    // stays put (never synthesize an unoffered id).
    expect(
      applyCursorReasoning(
        "grok-4.5-xhigh",
        undefined,
        true,
        new Set(["grok-4.5-xhigh"]),
      ),
    ).toBe("grok-4.5-xhigh");
  });

  it("an explicit level retargets a level-suffixed base from persisted pre-v6 picks", () => {
    // The persisted flagship pick grok-4.5-xhigh + the pill's Medium →
    // the catalog's medium id, not a silently-ignored pick.
    expect(
      applyCursorReasoning(
        "grok-4.5-xhigh",
        "medium",
        false,
        new Set(["grok-4.5-xhigh", "grok-4.5-thinking-medium"]),
      ),
    ).toBe("grok-4.5-thinking-medium");
    // Bare-level shape works too.
    expect(
      applyCursorReasoning(
        "grok-4.5-xhigh",
        "low",
        false,
        new Set(["grok-4.5-xhigh", "grok-4.5-low"]),
      ),
    ).toBe("grok-4.5-low");
    // A -thinking-<level> base re-targets on its stem (no -thinking-thinking-).
    expect(
      applyCursorReasoning(
        "grok-4.5-thinking-high",
        "low",
        false,
        new Set(["grok-4.5-thinking-low", "grok-4.5-thinking-high"]),
      ),
    ).toBe("grok-4.5-thinking-low");
    // Fast + retarget prefers the fast+level shapes.
    expect(
      applyCursorReasoning(
        "grok-4.5-xhigh",
        "medium",
        true,
        new Set([
          "grok-4.5-fast-medium",
          "grok-4.5-thinking-medium",
          "grok-4.5-fast-xhigh",
        ]),
      ),
    ).toBe("grok-4.5-fast-medium");
  });

  it("fast on a LEVEL-suffixed base swaps to its verified fast twin (both shapes)", () => {
    // Grok's scheme (verified via `cursor-agent models` 2026-07-10): -fast
    // inserts BEFORE the trailing level.
    expect(
      applyCursorReasoning(
        "grok-4.5-xhigh",
        undefined,
        true,
        new Set(["grok-4.5-xhigh", "grok-4.5-fast-xhigh"]),
      ),
    ).toBe("grok-4.5-fast-xhigh");
    // Opus/Sol's scheme: -fast APPENDS after the level.
    expect(
      applyCursorReasoning(
        "claude-opus-4-8-thinking-high",
        undefined,
        true,
        new Set(["claude-opus-4-8-thinking-high-fast"]),
      ),
    ).toBe("claude-opus-4-8-thinking-high-fast");
  });

  it("prefers the most specific (fast + level) variant, then falls back through the shapes", () => {
    // Both the fast+level and the level-only variants exist → the fast+level wins.
    expect(
      applyCursorReasoning(
        "grok-4.5",
        "high",
        true,
        new Set(["grok-4.5-thinking-high-fast", "grok-4.5-thinking-high"]),
      ),
    ).toBe("grok-4.5-thinking-high-fast");
    // Only the alternate fast+level shape exists.
    expect(
      applyCursorReasoning(
        "grok-4.5",
        "medium",
        true,
        new Set(["grok-4.5-fast-medium"]),
      ),
    ).toBe("grok-4.5-fast-medium");
  });

  it("applies fast alone (no effort) when only a -fast variant exists", () => {
    expect(
      applyCursorReasoning(
        "composer-2.5",
        undefined,
        true,
        new Set(["composer-2.5-fast"]),
      ),
    ).toBe("composer-2.5-fast");
  });

  it("applies effort alone (no fast) via -thinking-<level> then -<level>", () => {
    expect(
      applyCursorReasoning(
        "grok-4.5",
        "low",
        false,
        new Set(["grok-4.5-thinking-low"]),
      ),
    ).toBe("grok-4.5-thinking-low");
    expect(
      applyCursorReasoning(
        "grok-4.5",
        "high",
        false,
        new Set(["grok-4.5-high"]),
      ),
    ).toBe("grok-4.5-high");
  });

  it("maps xhigh exactly while still rejecting non-Cursor max/ultracode tiers", () => {
    expect(
      applyCursorReasoning(
        "grok-4.6",
        "xhigh",
        false,
        new Set(["grok-4.6", "grok-4.6-thinking-xhigh"]),
      ),
    ).toBe("grok-4.6-thinking-xhigh");
    expect(
      applyCursorReasoning(
        "grok-4.6",
        "ultracode",
        false,
        new Set(["grok-4.6", "grok-4.6-thinking-ultracode"]),
      ),
    ).toBe("grok-4.6");
  });

  // The curated Grok base is the level-free grok-4.5,
  // which is NOT itself a live id. When no level/fast candidate lands and the
  // bare base isn't offered, it completes to the model's top tier instead of
  // leaking a dead id (which resolveValidModelId would then punt to Composer).
  it("completes a non-live level-free base to its top tier (id-completion)", () => {
    // No effort, fast off → the -xhigh flagship.
    expect(
      applyCursorReasoning(
        "grok-4.5",
        undefined,
        false,
        new Set(["grok-4.5-xhigh"]),
      ),
    ).toBe("grok-4.5-xhigh");
    // Fast on → the verified fast flagship shape wins.
    expect(
      applyCursorReasoning(
        "grok-4.5",
        undefined,
        true,
        new Set(["grok-4.5-xhigh", "grok-4.5-fast-xhigh"]),
      ),
    ).toBe("grok-4.5-fast-xhigh");
    // A real level pick still beats completion.
    expect(
      applyCursorReasoning(
        "grok-4.5",
        "high",
        false,
        new Set(["grok-4.5-thinking-high", "grok-4.5-xhigh"]),
      ),
    ).toBe("grok-4.5-thinking-high");
    // A live bare base never completes (nothing to fix).
    expect(
      applyCursorReasoning(
        "grok-4.5",
        undefined,
        false,
        new Set(["grok-4.5", "grok-4.5-xhigh"]),
      ),
    ).toBe("grok-4.5");
  });
});

describe("CursorSdkAdapter — model is always passed AND validated", () => {
  it.each(["newSession", "loadSession"] as const)("refuses %s from the old Local account after a held registry read crosses an account switch", async operation => {
    let release!: (models: unknown[]) => void, started!: () => void;
    const catalog = new Promise(resolve => { release = resolve; });
    const discoveryStarted = new Promise<void>(resolve => { started = resolve; });
    modelsListSpy.mockImplementation(() => { started(); return catalog; });
    let account = "account-a";
    const adapter = new CursorSdkAdapter({ ...makeCtx(), authenticationContext: () => account });
    const options = { cwd: "/tmp/proj", env: {
      CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7",
    } };
    const pending = (operation === "newSession" ? adapter.newSession(options)
      : adapter.loadSession({ ...options, sessionId: "saved" }))
      .then(value => ({ value }), error => ({ error }));
    try {
      await discoveryStarted;
      account = "account-b";
      release([{ id: "grok-4.7", parameters: [] }]);
      expect(await pending).toMatchObject({ error: { failure: { kind: "lifecycle-superseded", stage: operation } } });
      expect(createSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      expect((await adapter.initialize())._meta?.models).toBeUndefined();
    } finally {
      release([]);
      await pending;
      await adapter.dispose();
    }
  });

  it.each(["create", "resume"] as const)("waits for the account's complete registry parameters before %s", async (operation) => {
    vi.useFakeTimers();
    let release!: (models: unknown[]) => void;
    const catalog = new Promise(resolve => { release = resolve; });
    let started!: () => void;
    const discoveryStarted = new Promise<void>(resolve => { started = resolve; });
    modelsListSpy.mockImplementation(() => { started(); return catalog; });
    const live = [{
      id: "grok-4.7",
      parameters: [
        { id: "context", values: [{ value: "256k" }] },
        { id: "reasoning_effort", values: [{ value: "high" }, { value: "xhigh" }] },
        { id: "fast", values: [{ value: "false" }, { value: "true" }] },
      ],
      variants: [{ displayName: "Grok", isDefault: true, params: [
        { id: "context", value: "256k" },
        { id: "reasoning_effort", value: "high" },
        { id: "fast", value: "false" },
      ] }],
    }];
    const validate = (options: { model: { params?: { id: string; value: string }[] } }) => {
      if (!options.model.params?.some(parameter => parameter.id === "context"))
        throw new Error('AI Model Not Found Invalid parameters for registry model: "grok-4.7"');
      return fakeAgent;
    };
    createSpy.mockImplementation(validate);
    resumeSpy.mockImplementation((_id, options) => validate(options));
    const adapter = new CursorSdkAdapter(makeCtx());
    const options = { cwd: "/tmp/proj", env: {
      CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7",
      ZEROS_THINKING_EFFORT: "xhigh", ZEROS_FAST_MODE: "0",
    } };
    const pending = (operation === "create" ? adapter.newSession(options)
      : adapter.loadSession({ ...options, sessionId: "saved-grok" }))
      .then(value => ({ value }), error => ({ error }));
    try {
      await discoveryStarted;
      await vi.advanceTimersByTimeAsync(0);
      expect(modelsListSpy).toHaveBeenCalledOnce();
      expect(createSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      release(live);
      const result = await pending;
      expect(result).toHaveProperty("value");
      const selection = operation === "create" ? createSpy.mock.calls[0][0].model : resumeSpy.mock.calls[0][1].model;
      expect(selection).toEqual({ id: "grok-4.7", params: [
        { id: "context", value: "256k" },
        { id: "reasoning_effort", value: "xhigh" },
        { id: "fast", value: "false" },
      ] });
      expect(operation === "create" ? createSpy : resumeSpy).toHaveBeenCalledOnce();
    } finally {
      release(live);
      await pending;
      await adapter.dispose();
      vi.useRealTimers();
    }
  });

  it("does not invent parameters absent from the account's explicit model schema", async () => {
    modelsListSpy.mockResolvedValue([{ id: "grok-4.7", parameters: [],
      variants: [{ displayName: "Grok", isDefault: true, params: [] }] }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7",
      } });
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      expect(createSpy.mock.calls[0][0].model).toEqual({ id: "grok-4.7" });
      expect(sendSpy.mock.calls[0][1].model).toEqual({ id: "grok-4.7" });
    } finally { await adapter.dispose(); }
  });

  it.each(["low", "medium", "high", "xhigh"].flatMap((effort) =>
    [false, true].map((fast) => ({ effort, fast })),
  ))("passes verified Grok 4.7 $effort / Fast=$fast on create, send and resume", async ({ effort, fast }) => {
    modelsListSpy.mockResolvedValue([{ id: "grok-4.7", parameters: [
      { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"].map(value => ({ value })) },
      { id: "fast", values: [{ value: "false" }, { value: "true" }] },
    ] }]);
    const env = {
      CURSOR_API_KEY: "key_test",
      CURSOR_MODEL: "grok-4.7",
      ZEROS_THINKING_EFFORT: effort,
      ZEROS_FAST_MODE: fast ? "1" : "0",
    };
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const fresh = await adapter.newSession({ cwd: "/tmp/proj", env });
      await adapter.prompt({ sessionId: fresh.session.sessionId, prompt: TEXT });
      await adapter.loadSession({
        executionId: "resumed-grok-47",
        sessionId: "prior-grok-47",
        cwd: "/tmp/proj",
        env,
      });
      const expected = {
        id: "grok-4.7",
        params: [{ id: "reasoning_effort", value: effort }, { id: "fast", value: String(fast) }],
      };
      expect(createSpy.mock.calls[0][0].model).toEqual(expected);
      expect(sendSpy.mock.calls[0][1].model).toEqual(expected);
      expect(resumeSpy.mock.calls.at(-1)?.[1].model).toEqual(expected);
    } finally {
      await adapter.dispose();
    }
  });

  it("preserves Grok 4.7's live context variant while overriding native reasoning and Fast parameters", async () => {
    modelsListSpy.mockResolvedValue([{
      id: "grok-4.7",
      displayName: "Grok 4.7",
      parameters: [
        { id: "context", values: [{ value: "256k" }, { value: "500k" }] },
        { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"].map((value) => ({ value })) },
        { id: "fast", values: [{ value: "false" }, { value: "true" }] },
      ],
      variants: [{
        displayName: "Grok 4.7 High Fast",
        params: [{ id: "context", value: "500k" }, { id: "reasoning_effort", value: "high" }, { id: "fast", value: "true" }],
        isDefault: true,
      }],
    }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const env = { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7", ZEROS_THINKING_EFFORT: "xhigh", ZEROS_FAST_MODE: "0" };
    try {
      const fresh = await adapter.newSession({ cwd: "/tmp/proj", env });
      await adapter.prompt({ sessionId: fresh.session.sessionId, prompt: TEXT });
      await adapter.loadSession({ executionId: "resumed-grok-47", sessionId: "prior-grok-47", cwd: "/tmp/proj", env });
      const expected = {
        id: "grok-4.7",
        params: [{ id: "context", value: "500k" }, { id: "reasoning_effort", value: "xhigh" }, { id: "fast", value: "false" }],
      };
      expect(createSpy.mock.calls[0][0].model).toEqual(expected);
      expect(sendSpy.mock.calls[0][1].model).toEqual(expected);
      expect(resumeSpy.mock.calls.at(-1)?.[1].model).toEqual(expected);
    } finally {
      await adapter.dispose();
    }
  });

  it("preserves cold Auto and its Fast request instead of coercing to Composer", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        CURSOR_MODEL: "auto",
        ZEROS_FAST_MODE: "1",
        ZEROS_THINKING_EFFORT: "xhigh",
      },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(createSpy.mock.calls[0][0].model).toEqual({
      id: "auto",
      params: [{ id: "fast", value: "true" }],
    });
    expect(sendSpy.mock.calls[0][1].model).toEqual({
      id: "auto",
      params: [{ id: "fast", value: "true" }],
    });
  });

  it("maps live Auto to Cursor's canonical default without carrying Grok effort", async () => {
    modelsListSpy.mockResolvedValue([
      {
        id: "default",
        displayName: "Auto",
        aliases: ["auto"],
        variants: [{ displayName: "Auto", params: [], isDefault: true }],
      },
      {
        id: "grok-4.6",
        displayName: "Cursor Grok 4.6",
        parameters: [
          {
            id: "effort",
            values: [
              { value: "low" },
              { value: "medium" },
              { value: "high" },
              { value: "xhigh" },
            ],
          },
          { id: "fast", values: [{ value: "false" }, { value: "true" }] },
        ],
        variants: [
          {
            displayName: "Cursor Grok 4.6",
            params: [
              { id: "effort", value: "high" },
              { id: "fast", value: "false" },
            ],
            isDefault: true,
          },
        ],
      },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        CURSOR_MODEL: "auto",
        ZEROS_FAST_MODE: "1",
        ZEROS_THINKING_EFFORT: "xhigh",
      },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(createSpy.mock.calls[0][0].model).toEqual({
      id: "default",
      params: [{ id: "fast", value: "true" }],
    });
    expect(sendSpy.mock.calls[0][1].model).toEqual({
      id: "default",
      params: [{ id: "fast", value: "true" }],
    });
    const auto = (await adapter.initialize())._meta?.models?.find(
      (model) => model.value === "default",
    );
    expect(auto).toMatchObject({
      value: "default",
      label: "Auto",
      selectable: true,
    });
    expect(auto).not.toHaveProperty("effortLevels");
    expect(
      (await adapter.initialize())._meta?.models?.find(
        (model) => model.value === "grok-4.6",
      ),
    ).toMatchObject({
      effortLevels: ["low", "medium", "high", "xhigh"],
      supportsFast: true,
    });
  });

  it.each([
    {
      name: "a false-only Fast definition",
      parameter: { id: "fast", values: [{ value: "false" }] },
    },
    {
      name: "an explicitly empty speed definition",
      parameter: { id: "speed", values: [] },
    },
  ])("does not synthesize Auto Fast over $name", async ({ parameter }) => {
    modelsListSpy.mockResolvedValue([
      {
        id: "default",
        displayName: "Auto",
        aliases: ["auto"],
        parameters: [parameter],
      },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        CURSOR_MODEL: "auto",
        ZEROS_FAST_MODE: "1",
        ZEROS_THINKING_EFFORT: "xhigh",
      },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(createSpy.mock.calls[0][0].model).toEqual({ id: "default" });
    expect(sendSpy.mock.calls[0][1].model).toEqual({ id: "default" });
    const auto = (await adapter.initialize())._meta?.models?.find(
      (model) => model.value === "default",
    );
    expect(auto).not.toHaveProperty("effortLevels");
    expect(auto).toMatchObject({ supportsFast: false });
  });

  it("lets an explicit live empty Grok effort definition override the curated cold fallback", async () => {
    modelsListSpy.mockResolvedValue([
      {
        id: "grok-4.6",
        displayName: "Cursor Grok 4.6",
        parameters: [
          { id: "effort", values: [] },
          { id: "fast", values: [{ value: "false" }] },
        ],
      },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        CURSOR_MODEL: "grok-4.6",
        ZEROS_THINKING_EFFORT: "xhigh",
        ZEROS_FAST_MODE: "1",
      },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(createSpy.mock.calls[0][0].model).toEqual({ id: "grok-4.6" });
    expect(sendSpy.mock.calls[0][1].model).toEqual({ id: "grok-4.6" });
    expect(
      (await adapter.initialize())._meta?.models?.find(
        (model) => model.value === "grok-4.6",
      ),
    ).toMatchObject({ effortLevels: [], supportsFast: false });
  });

  it("refuses an unverified Grok parameter schema without sending guessed settings", async () => {
    modelsListSpy.mockResolvedValue([{ id: "grok-4.6", displayName: "Grok 4.6" }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await expect(adapter.newSession({ cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6",
        ZEROS_THINKING_EFFORT: "xhigh", ZEROS_FAST_MODE: "1",
      } })).rejects.toMatchObject({ failure: { advice: expect.stringContaining("choose another model") } });
      expect(createSpy).not.toHaveBeenCalled();
      expect(sendSpy).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });

  it.each([
    {
      name: "effort is explicitly empty but Fast is unknown",
      parameters: [{ id: "effort", values: [] }],

    },
    {
      name: "Fast is explicitly unsupported but effort is unknown",
      parameters: [{ id: "fast", values: [{ value: "false" }] }],

    },
  ])("does not synthesize a missing Grok parameter when $name", async (fixture) => {
    modelsListSpy.mockResolvedValue([
      {
        id: "grok-4.6",
        displayName: "Cursor Grok 4.6",
        parameters: fixture.parameters,
      },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        CURSOR_MODEL: "grok-4.6",
        ZEROS_THINKING_EFFORT: "xhigh",
        ZEROS_FAST_MODE: "1",
      },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    const expected = { id: "grok-4.6" };
    expect(createSpy.mock.calls[0][0].model).toEqual(expected);
    expect(sendSpy.mock.calls[0][1].model).toEqual(expected);
  });

  it("maps Grok 4.6 effort and Fast to SDK params on create, send, and resume", async () => {
    modelsListSpy.mockResolvedValue([
      {
        id: "grok-4.6",
        displayName: "Cursor Grok 4.6",
        parameters: [
          {
            id: "effort",
            values: [
              { value: "low" },
              { value: "medium" },
              { value: "high" },
              { value: "xhigh" },
            ],
          },
          { id: "fast", values: [{ value: "false" }, { value: "true" }] },
        ],
        variants: [
          {
            displayName: "Cursor Grok 4.6",
            params: [
              { id: "effort", value: "high" },
              { id: "fast", value: "false" },
            ],
            isDefault: true,
          },
        ],
      },
    ]);
    const env = {
      CURSOR_API_KEY: "key_test",
      CURSOR_MODEL: "grok-4.6",
      ZEROS_THINKING_EFFORT: "xhigh",
      ZEROS_FAST_MODE: "1",
    };
    const adapter = new CursorSdkAdapter(makeCtx());
    const fresh = await adapter.newSession({ cwd: "/tmp/proj", env });
    await adapter.prompt({ sessionId: fresh.session.sessionId, prompt: TEXT });
    await adapter.loadSession({
      executionId: "resumed-grok-46",
      sessionId: "prior-grok-46",
      cwd: "/tmp/proj",
      env,
    });

    const expected = {
      id: "grok-4.6",
      params: [
        { id: "effort", value: "xhigh" },
        { id: "fast", value: "true" },
      ],
    };
    expect(createSpy.mock.calls[0][0].model).toEqual(expected);
    expect(sendSpy.mock.calls[0][1].model).toEqual(expected);
    expect(resumeSpy.mock.calls.at(-1)?.[1].model).toEqual(expected);
  });

  it("keeps a saved default Router selection instead of silently choosing Composer", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.loadSession({
      sessionId: "saved-router",
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "default" },
    });
    expect(resumeSpy.mock.calls[0][1].model).toEqual({ id: "default" });
  });

  it("passes the resolved default (composer-2.5) to send() on a fresh session", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });
    const completed = await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT,
    });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const [, opts] = sendSpy.mock.calls[0];
    expect(opts).toMatchObject({
      mode: "agent",
      model: { id: "composer-2.5" },
    });
    expect(completed.response.effectiveModel).toBe("composer-2.5");
    expect(sendSpy.mock.calls[0][1].idempotencyKey).toMatch(/^zeros-/);
  });

  it("uses the engine-owned turn identity for a stable provider idempotency key", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });
    await adapter.prompt({
      sessionId: session.sessionId,
      turnId: "user-message-42",
      prompt: TEXT,
    });

    const key = sendSpy.mock.calls[0][1].idempotencyKey;
    expect(key).toMatch(/^zeros-[a-f0-9]{32}$/);
    expect(key).not.toContain("user-message-42");
  });

  it("keeps the same provider idempotency key after the execution is recovered", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const first = await adapter.newSession({
      executionId: "execution-before-recovery",
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });
    await adapter.prompt({
      sessionId: first.session.sessionId,
      turnId: "user-message-retried",
      prompt: TEXT,
    });
    const firstKey = sendSpy.mock.calls[0][1].idempotencyKey;

    const recovered = await adapter.loadSession({
      executionId: "execution-after-recovery",
      providerBinding: {
        version: 1,
        kind: "native",
        providerId: "cursor",
        resumeId: "agent-xyz",
      },
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });
    await adapter.prompt({
      sessionId: recovered.executionId!,
      turnId: "user-message-retried",
      prompt: TEXT,
    });

    expect(sendSpy.mock.calls[1][1].idempotencyKey).toBe(firstKey);
  });

  it("surfaces wait().result when a successful run streams no assistant event", async () => {
    sendSpy.mockResolvedValueOnce({
      id: "run-final-only",
      stream: async function* () {
        yield { type: "status", status: "RUNNING" };
      },
      wait: async () => ({ status: "finished", result: "PINGOK" }),
      cancel: async () => {},
    });
    const ctx = makeCtx();
    const updateSpy = vi.fn();
    ctx.emit.onSessionUpdate = updateSpy;
    const adapter = new CursorSdkAdapter(ctx);
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });

    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(
      updateSpy.mock.calls.map(([, notification]) =>
        notification.update.sessionUpdate === "agent_message_chunk"
          ? notification.update.content.text
          : null,
      ),
    ).toContain("PINGOK");
  });

  it.each(["I will inspect this.", "Final "])("recovers the final answer after %j", async (initial) => {
    sendSpy.mockResolvedValueOnce({
      id: "run-recovery", stream: async function* () {
        yield { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: initial }] } };
      }, wait: async () => ({ status: "finished", result: "Final answer" }), cancel: async () => {},
    });
    const ctx = makeCtx();
    let messages: AgentMessage[] = [];
    ctx.emit.onSessionUpdate = (_agent, notification) => { messages = applyUpdate(messages, notification); };
    const adapter = new CursorSdkAdapter(ctx);
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } });
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      const text = messages.filter((m) => m.kind === "text").map((m) => m.text);
      expect(text).toEqual(initial === "Final " ? ["Final answer"] : [initial, "Final answer"]);
    } finally { await adapter.dispose(); }
  });

  it("does not duplicate wait().result after assistant text was streamed", async () => {
    sendSpy.mockResolvedValueOnce({
      id: "run-stream-and-final",
      stream: async function* () {
        yield {
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "PINGOK" }],
          },
        };
      },
      wait: async () => ({ status: "finished", result: "PINGOK" }),
      cancel: async () => {},
    });
    const ctx = makeCtx();
    const updateSpy = vi.fn();
    ctx.emit.onSessionUpdate = updateSpy;
    const adapter = new CursorSdkAdapter(ctx);
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });

    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    const messages = updateSpy.mock.calls.reduce<AgentMessage[]>(
      (state, [, notification]) => applyUpdate(state, notification), [],
    );
    expect(messages.filter((m) => m.kind === "text")).toEqual([
      expect.objectContaining({ text: "PINGOK", phase: "final_answer" }),
    ]);
  });

  it("returns the SDK's per-turn token usage from the stream", async () => {
    sendSpy.mockResolvedValueOnce({
      id: "run-usage",
      stream: async function* () {
        yield {
          type: "usage",
          usage: {
            inputTokens: 120,
            outputTokens: 30,
            cacheReadTokens: 80,
            cacheWriteTokens: 4,
            totalTokens: 150,
            reasoningTokens: 7,
          },
        };
      },
      wait: async () => ({ status: "finished" }),
      cancel: async () => {},
    });
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });

    const completed = await adapter.prompt({
      sessionId: session.sessionId,
      prompt: TEXT,
    });

    expect(completed.response.usage).toEqual({
      inputTokens: 120,
      outputTokens: 30,
      cacheReadTokens: 80,
      cacheWriteTokens: 4,
      reasoningTokens: 7,
      accountingVersion: 1,
      costKind: "reported",
    });
  });

  it("does not attribute another run's late aggregate bill to this turn", async () => {
    usageSpy.mockResolvedValue({ ...EMPTY_AGENT_USAGE, cost: { rawCostCents: 19, chargedCents: 12.5 } });
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } });
    const completed = await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
    expect(completed.response.usage).toBeUndefined();
  });

  it("never lets a hung billing lookup delay the agent turn", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });
    usageSpy.mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const prompt = adapter.prompt({
        sessionId: session.sessionId,
        prompt: TEXT,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(prompt).resolves.toMatchObject({
        response: { stopReason: "end_turn" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("binds model on Agent.resume() so resumed chats don't throw 'explicit model'", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.loadSession({
      sessionId: "prior-agent-id",
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2" },
    });

    expect(resumeSpy).toHaveBeenCalledTimes(1);
    const [agentId, opts] = resumeSpy.mock.calls[0];
    expect(agentId).toBe("prior-agent-id");
    expect(opts).toMatchObject({ model: { id: "composer-2" } });
  });

  it("VALIDATES against the live catalog: a stale CURSOR_MODEL falls back instead of throwing", async () => {
    // The account's real catalog (no composer-2-fast).
    modelsListSpy.mockResolvedValue([
      { id: "composer-2.5", displayName: "Composer 2.5" },
      { id: "composer-2", displayName: "Composer 2" },
      { id: "gpt-5.5", displayName: "GPT-5.5" },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2-fast" },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    // create() and send() must receive a VALID model, not the stale pick.
    const [createOpts] = createSpy.mock.calls[0];
    expect(createOpts).toMatchObject({ model: { id: "composer-2.5" } });
    const [, sendOpts] = sendSpy.mock.calls[0];
    expect(sendOpts.model).toEqual({ id: "composer-2.5" });
  });

  it("preserves live aliases, parameters, variants, and local selectability metadata", async () => {
    modelsListSpy.mockResolvedValue([
      {
        id: "default",
        displayName: "Router",
        description: "Choose automatically",
        aliases: ["auto"],
      },
      {
        id: "composer-2.5",
        displayName: "Composer 2.5",
        description: "Cursor's coding model",
        aliases: ["composer"],
        parameters: [
          {
            id: "speed",
            displayName: "Speed",
            values: [{ value: "fast", displayName: "Fast" }],
          },
        ],
        variants: [
          {
            displayName: "Balanced",
            description: "Balanced defaults",
            params: [{ id: "speed", value: "balanced" }],
            isDefault: true,
          },
        ],
      },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" },
    });

    const models = (await adapter.initialize())._meta?.models ?? [];
    expect(models.find((model) => model.value === "default")).toMatchObject({
      label: "Router",
      description: "Choose automatically",
      aliases: ["auto"],
      selectable: true,
    });
    expect(
      models.find((model) => model.value === "composer-2.5"),
    ).toMatchObject({
      aliases: ["composer"],
      selectable: true,
      parameters: [
        {
          id: "speed",
          label: "Speed",
          values: [{ value: "fast", label: "Fast" }],
        },
      ],
      variants: [
        {
          label: "Balanced",
          description: "Balanced defaults",
          parameters: [{ id: "speed", value: "balanced" }],
          isDefault: true,
        },
      ],
    });
    expect(createSpy.mock.calls[0][0].model).toEqual({
      id: "composer-2.5",
      params: [{ id: "speed", value: "balanced" }],
    });
  });

  it("honors an explicit live non-selectable answer for Auto/Router", async () => {
    modelsListSpy.mockResolvedValue([
      {
        id: "default",
        displayName: "Router",
        selectable: false,
      },
      { id: "composer-2.5", displayName: "Composer 2.5" },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "default" },
    });

    expect(
      (await adapter.initialize())._meta?.models?.find(
        (model) => model.value === "default",
      ),
    ).toMatchObject({ selectable: false });
    expect(createSpy.mock.calls[0][0].model).toEqual({ id: "composer-2.5" });
  });

  it("invalidates account model metadata when the API key changes", async () => {
    modelsListSpy
      .mockResolvedValueOnce([
        { id: "composer-2.5", displayName: "Account A Composer" },
      ])
      .mockResolvedValueOnce([
        { id: "composer-2", displayName: "Account B Composer" },
      ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_account_a" },
    });
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_account_b" },
    });

    expect(modelsListSpy).toHaveBeenCalledTimes(2);
    expect((await adapter.initialize())._meta?.models?.[0]?.label).toBe(
      "Account B Composer",
    );
  });

  it("keeps each live session on the model catalog discovered for its API key", async () => {
    modelsListSpy
      .mockResolvedValueOnce([
        { id: "composer-2.5", displayName: "Account A Composer" },
      ])
      .mockResolvedValueOnce([
        { id: "composer-2", displayName: "Account B Composer" },
      ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const accountA = await adapter.newSession({
      executionId: "execution-account-a",
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_account_a",
        CURSOR_MODEL: "composer-2.5",
      },
    });
    const accountB = await adapter.newSession({
      executionId: "execution-account-b",
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_account_b",
        CURSOR_MODEL: "composer-2",
      },
    });
    sendSpy.mockClear();

    await adapter.prompt({
      sessionId: accountA.session.sessionId,
      prompt: TEXT,
    });
    await adapter.prompt({
      sessionId: accountB.session.sessionId,
      prompt: TEXT,
    });

    expect(sendSpy.mock.calls[0][1].model).toEqual({ id: "composer-2.5" });
    expect(sendSpy.mock.calls[1][1].model).toEqual({ id: "composer-2" });
  });

  it("applies live model, effort, and fast changes to the next send", async () => {
    modelsListSpy.mockResolvedValue([
      { id: "grok-4.5", displayName: "Grok 4.5" },
      {
        id: "grok-4.5-thinking-high-fast",
        displayName: "Grok 4.5 High Fast",
      },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        CURSOR_MODEL: "grok-4.5",
        ZEROS_THINKING_EFFORT: "low",
      },
    });

    await adapter.updateConfig({
      sessionId: session.sessionId,
      env: {
        CURSOR_MODEL: "grok-4.5",
        ZEROS_THINKING_EFFORT: "high",
        ZEROS_FAST_MODE: "1",
      },
    });
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(sendSpy.mock.calls[0][1].model).toEqual({
      id: "grok-4.5-thinking-high-fast",
    });
  });
  it.each(["Local", "organization-local"])("keeps complete composer snapshot semantics for %s sessions", async owner => {
    modelsListSpy.mockResolvedValue([{ id: "grok-4.6", parameters: [] }, { id: "composer-2.5", parameters: [] }]);
    const adapter = new CursorSdkAdapter({ ...makeCtx(), authenticationContext: () => owner });
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj",
        env: { CURSOR_API_KEY: "fixture-local-key", CURSOR_MODEL: "grok-4.6" } });
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      await adapter.updateConfig({ sessionId: session.sessionId, env: { ZEROS_FAST_MODE: "0" } });
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      expect(sendSpy.mock.calls.map(call => call[1].model)).toEqual([{ id: "grok-4.6" }, { id: "composer-2.5" }]);
    } finally { await adapter.dispose(); }
  });
  it("still requires an explicit model in a Local exact-model qualification snapshot", async () => {
    modelsListSpy.mockResolvedValue([{ id: "grok-4.6", parameters: [] }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "fixture-local-key", CURSOR_MODEL: "grok-4.6", ZEROS_REQUIRE_EXACT_MODEL: "1",
      } });
      await expect(adapter.updateConfig({ sessionId: session.sessionId, env: { ZEROS_FAST_MODE: "0" } }))
        .rejects.toThrow("Exact model selection requires an explicit model identifier");
      expect(sendSpy).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });
});

describe("Cursor modes — Ask / Auto / Full access + autoReview rebuild", () => {
  const NEW = { cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test" } };

  it("a fresh session is born in Auto: create gets autoReview:true, advertises the 3 modes", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession(NEW);
    const [createOpts] = createSpy.mock.calls[0];
    // Auto = sdk mode "agent" + create-time autoReview.
    expect(createOpts).toMatchObject({
      mode: "agent",
      local: { autoReview: true },
    });
    expect(session.modes?.currentModeId).toBe("auto");
    expect(
      session.modes?.availableModes.map((m: { id: string }) => m.id),
    ).toEqual(["plan", "auto", "agent"]);
  });

  it("maps each Zeros mode to the sdk mode on send (plan→plan, auto/agent→agent)", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession(NEW);
    const id = session.sessionId;

    await adapter.prompt({ sessionId: id, prompt: TEXT }); // default Auto
    expect(sendSpy.mock.calls[0][1]).toMatchObject({ mode: "agent" });

    await adapter.setMode({ sessionId: id, modeId: "plan" }); // Ask
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(sendSpy.mock.calls[1][1]).toMatchObject({ mode: "plan" });

    await adapter.setMode({ sessionId: id, modeId: "agent" }); // Full access
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(sendSpy.mock.calls[2][1]).toMatchObject({ mode: "agent" });
  });

  it("rebuilds the agent (Agent.resume) ONLY when the autoReview gate flips", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession(NEW); // Auto → applied autoReview:true
    const id = session.sessionId;
    resumeSpy.mockClear();

    // Auto → Full access: autoReview true→false → one rebuild (autoReview omitted).
    await adapter.setMode({ sessionId: id, modeId: "agent" });
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    // Rebuild resumes Cursor's provider-owned agent id, never the distinct
    // Zeros execution route used by prompt/cancel/cache dispatch.
    expect(resumeSpy.mock.calls[0][0]).toBe("agent-xyz");
    expect(resumeSpy.mock.calls[0][1].local).not.toHaveProperty("autoReview");

    // Prompt again, same mode → no further rebuild.
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    // Full access → Ask: both autoReview off → still no rebuild, just a mode swap.
    await adapter.setMode({ sessionId: id, modeId: "plan" });
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(resumeSpy).toHaveBeenCalledTimes(1);

    // Ask → Auto: autoReview false→true → rebuild with autoReview:true.
    await adapter.setMode({ sessionId: id, modeId: "auto" });
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(resumeSpy).toHaveBeenCalledTimes(2);
    expect(resumeSpy.mock.calls[1][1].local).toMatchObject({
      autoReview: true,
    });
  });

  it("a failed rebuild keeps the turn alive (old agent retained, retried next prompt)", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession(NEW);
    const id = session.sessionId;
    resumeSpy.mockClear().mockRejectedValueOnce(new Error("resume boom"));

    await adapter.setMode({ sessionId: id, modeId: "agent" });
    // Rebuild throws internally but the prompt still sends (best-effort gate).
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(sendSpy).toHaveBeenCalled();

    // appliedAutoReview stayed stale → next prompt retries the rebuild.
    resumeSpy.mockResolvedValue(fakeAgent);
    await adapter.prompt({ sessionId: id, prompt: TEXT });
    expect(resumeSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("reports and uses the replacement SDK id after a stale resume falls back fresh", async () => {
    resumeSpy.mockRejectedValueOnce(
      new Error("Agent prior-agent-id not found"),
    );
    const adapter = new CursorSdkAdapter(makeCtx());
    const loaded = await adapter.loadSession({
      sessionId: "prior-agent-id",
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });

    expect(loaded).toMatchObject({
      resumedFresh: true,
      replacementSessionId: "agent-xyz",
    });

    resumeSpy.mockClear().mockResolvedValue(fakeAgent);
    await adapter.setMode({
      sessionId: "prior-agent-id",
      modeId: "agent",
    });
    await adapter.prompt({ sessionId: "prior-agent-id", prompt: TEXT });
    expect(resumeSpy.mock.calls[0][0]).toBe("agent-xyz");
  });

  it("routes a resumed Cursor agent through a distinct Zeros execution id", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    const loaded = await adapter.loadSession({
      executionId: "zeros-execution-1",
      providerBinding: {
        version: 1,
        providerId: "cursor",
        kind: "native",
        resumeId: "cursor-agent-previous",
      },
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });

    expect(resumeSpy).toHaveBeenCalledWith(
      "cursor-agent-previous",
      expect.any(Object),
    );
    expect(loaded.providerBinding).toEqual({
      version: 1,
      providerId: "cursor",
      kind: "native",
      resumeId: "agent-xyz",
    });
    await adapter.prompt({ sessionId: "zeros-execution-1", prompt: TEXT });
    expect(sendSpy).toHaveBeenCalled();
  });
});

describe("isCursorModelGatedError (pure)", () => {
  it("matches model/Max-Mode gating reasons", () => {
    for (const m of [
      "This model requires Max Mode, which isn't available on your plan.",
      "Cannot use this model: gpt-5.5. Available models: …",
      "unsupported model",
      "The model claude-opus-4-7 is not available for local agents.",
    ]) {
      expect(isCursorModelGatedError(m)).toBe(true);
    }
  });

  it("does NOT match auth / network / transient failures (those shouldn't retry a different model)", () => {
    for (const m of [
      "unauthenticated",
      "Invalid API key",
      "NGHTTP2_FRAME_SIZE_ERROR",
      "connection reset",
      "Agent abc not found",
    ]) {
      expect(isCursorModelGatedError(m)).toBe(false);
    }
  });
});

describe("CursorSdkAdapter — reject-recovery on a model the account can't run", () => {
  it.each(["create", "send", "wait"])("uses a native model code for one confirmed fallback at %s", async (stage) => {
    modelsListSpy.mockResolvedValue([
      { id: "composer-2.5", displayName: "Composer 2.5" },
      { id: "composer-2", displayName: "Composer 2" },
      { id: "default", displayName: "Auto", aliases: ["auto"] },
    ]);
    const error = { code: "invalid_model", message: "Selection rejected." };
    if (stage === "create") createSpy.mockRejectedValueOnce(error);
    else if (stage === "send") sendSpy.mockRejectedValueOnce(error);
    else sendSpy.mockResolvedValueOnce({ ...makeRun("error"), wait: async () => ({ status: "error", error }) });
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" } });
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).resolves.toMatchObject({ stopReason: "end_turn" });
      // The next curated fallback, never the uncurated `composer-2`.
      expect(sendSpy.mock.calls.at(-1)?.[1].model).toEqual({ id: "default" });
      expect(stage === "create" ? createSpy : sendSpy).toHaveBeenCalledTimes(2);
      expect(storeGetSpy).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });

  it("does not replay model-gated work after callback output already ran", async () => {
    modelsListSpy.mockResolvedValue([
      { id: "composer-2.5", displayName: "Composer 2.5" },
      { id: "composer-2", displayName: "Composer 2" },
      { id: "default", displayName: "Auto", aliases: ["auto"] },
    ]);
    sendSpy.mockImplementationOnce(async (_message, options) => {
      options.onDelta({ update: { type: "text-delta", text: "Partial work" } });
      return { ...makeRun("error"), wait: async () => ({ status: "error", error: { code: "invalid_model", message: "Selection rejected." } }) };
    });
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" } });
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toMatchObject({ failure: { kind: "protocol-error" } });
      expect(sendSpy).toHaveBeenCalledTimes(1);
    } finally { await adapter.dispose(); }
  });

  it("reads the store's real error, then retries once with a confirmed-good model", async () => {
    // Account catalog includes composer-2.5 (so it's the picked default),
    // Auto (the next curated fallback) and the uncurated composer-2.
    modelsListSpy.mockResolvedValue([
      { id: "composer-2.5", displayName: "Composer 2.5" },
      { id: "composer-2", displayName: "Composer 2" },
      { id: "default", displayName: "Auto", aliases: ["auto"] },
    ]);
    // First run errors (detail-less wait); second run succeeds.
    sendSpy
      .mockImplementationOnce(async () => makeRun("error"))
      .mockImplementationOnce(async () => makeRun("finished"));
    // The store holds the REAL reason wait() hides — a Max-Mode gate.
    storeGetSpy.mockResolvedValue({
      status: "error",
      error: "This model requires Max Mode, unavailable on your plan.",
    });

    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" },
    });
    // Should NOT throw — the retry recovers the turn.
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls[0][1].model).toEqual({ id: "composer-2.5" });
    expect(sendSpy.mock.calls[1][1].model).toEqual({ id: "default" }); // curated fallback
    // The store was consulted to recover the real reason.
    expect(storeGetSpy).toHaveBeenCalled();
  });

  it("does NOT retry (and surfaces the real error) when the failure isn't model-gated", async () => {
    modelsListSpy.mockResolvedValue([
      { id: "composer-2.5", displayName: "Composer 2.5" },
      { id: "composer-2", displayName: "Composer 2" },
      { id: "default", displayName: "Auto", aliases: ["auto"] },
    ]);
    sendSpy.mockImplementation(async () => makeRun("error"));
    storeGetSpy.mockResolvedValue({
      status: "error",
      error: "unauthenticated: invalid API key",
    });

    const adapter = new CursorSdkAdapter(makeCtx());
    const { session } = await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" },
    });
    await expect(
      adapter.prompt({ sessionId: session.sessionId, prompt: TEXT }),
    ).rejects.toMatchObject({
      // classifyCursorSdkError routes "unauthenticated"/"api key" → auth-required.
      failure: { kind: "auth-required" },
    });
    // No wasted retry on a non-model failure.
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });
});

describe("CursorSdkAdapter — multi-root workspaces (@cursor/sdk 1.0.28 local.dirs)", () => {
  it("accepts native absolute paths on Windows as well as POSIX", () => {
    expect(
      parseCursorAdditionalDirs(
        '["C:\\\\work\\\\api","relative\\\\path"]',
        path.win32,
      ),
    ).toEqual(["C:\\work\\api"]);
  });

  it("carries /add-dir directories into local.dirs with cwd first", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        ZEROS_ADDITIONAL_DIRS: '["/work/api","/work/web","/tmp/proj"]',
      },
    });

    const [opts] = createSpy.mock.calls[0];
    // cwd stays the PRIMARY root (shell cwd + agent-store scoping); the extra
    // roots widen rule/skill/context loading. The duplicate cwd entry is dropped.
    expect(opts.local.cwd).toBe("/tmp/proj");
    expect(opts.local.dirs).toEqual(["/tmp/proj", "/work/api", "/work/web"]);
  });

  it("omits local.dirs entirely for a single-root chat", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test" },
    });
    expect(createSpy.mock.calls[0][0].local).not.toHaveProperty("dirs");
  });

  it("ignores a malformed or relative additional-dirs value", async () => {
    const adapter = new CursorSdkAdapter(makeCtx());
    await adapter.newSession({
      cwd: "/tmp/proj",
      env: {
        CURSOR_API_KEY: "key_test",
        ZEROS_ADDITIONAL_DIRS: '["relative/path", 7, "  "]',
      },
    });
    expect(createSpy.mock.calls[0][0].local).not.toHaveProperty("dirs");

    createSpy.mockClear();
    const tolerant = new CursorSdkAdapter(makeCtx());
    await tolerant.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", ZEROS_ADDITIONAL_DIRS: "not-json" },
    });
    expect(createSpy.mock.calls[0][0].local).not.toHaveProperty("dirs");
  });
});

describe("CursorSdkAdapter — bounded registry discovery", () => {
  it.each(["newSession", "loadSession"] as const)("%s refuses after the bounded discovery budget and ignores a late schema", async (operation) => {
    vi.useFakeTimers();
    let release!: (models: unknown[]) => void, started!: () => void;
    const catalog = new Promise(resolve => { release = resolve; });
    const discoveryStarted = new Promise<void>(resolve => { started = resolve; });
    modelsListSpy.mockImplementation(() => { started(); return catalog; });
    const adapter = new CursorSdkAdapter(makeCtx());
    const options = { cwd: "/tmp/proj", env: {
      CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6",
      ZEROS_THINKING_EFFORT: "xhigh", ZEROS_FAST_MODE: "1",
    } };
    const pending = (operation === "newSession" ? adapter.newSession(options)
      : adapter.loadSession({ ...options, sessionId: "saved" }))
      .then(value => ({ value }), error => ({ error }));
    try {
      await discoveryStarted;
      await vi.advanceTimersByTimeAsync(19_999);
      expect(createSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toMatchObject({ error: { failure: { kind: "transport-closed", advice: expect.stringContaining("Try again") } } });
      release([{ id: "grok-4.6", parameters: [] }]);
      await vi.advanceTimersByTimeAsync(0);
      expect(createSpy).not.toHaveBeenCalled();
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(modelsListSpy).toHaveBeenCalledOnce();
    } finally {
      release([]);
      await pending;
      await adapter.dispose();
      vi.useRealTimers();
    }
  });

  it("refuses a failed Grok catalog read on resume without a native request", async () => {
    modelsListSpy.mockRejectedValue(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await expect(adapter.loadSession({ sessionId: "saved", cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6",
        ZEROS_THINKING_EFFORT: "xhigh", ZEROS_FAST_MODE: "1",
      } })).rejects.toMatchObject({ failure: { kind: "transport-closed", stage: "loadSession", advice: expect.stringContaining("Try again") } });
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(createSpy).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });

  it("creates the agent immediately while a hung catalog request continues", async () => {
    let releaseCatalog = () => {};
    modelsListSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseCatalog = () => resolve([{ id: "composer-2.5" }]);
        }),
    );
    try {
      const adapter = new CursorSdkAdapter(makeCtx());
      const flight = adapter.newSession({
        cwd: "/tmp/proj",
        env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" },
      });
      await Promise.race([
        flight,
        new Promise<never>((_resolve, reject) => {
          setTimeout(
            () => reject(new Error("session start waited for model catalog")),
            250,
          );
        }),
      ]);
      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.calls[0][0].model).toEqual({ id: "composer-2.5" });
    } finally {
      releaseCatalog();
    }
  });
});

describe("CursorSdkAdapter — registry model denial recovery", () => {
  const ENV = { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7" };
  // `composer-2` is an account model but not a curated row: never a fallback.
  const MODELS = [{ id: "grok-4.7", parameters: [] }, { id: "composer-2", parameters: [] }, { id: "composer-2.5", parameters: [] }];
  const REJECTION = { code: "invalid_model", message: "The selected model cannot run on this account." };
  function setup() {
    modelsListSpy.mockResolvedValue(MODELS);
    const ctx = makeCtx();
    let messages: AgentMessage[] = [];
    ctx.emit.onSessionUpdate = (_agent, event) => { messages = applyUpdate(messages, event); };
    return {
      adapter: new CursorSdkAdapter(ctx),
      notices: () => messages.filter(message => message.kind === "text" && message.modelFallback),
    };
  }

  it.each(["send", "wait"])("uses the confirmed fallback again on the next turn after a %s rejection", async stage => {
    const { adapter, notices } = setup();
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      if (stage === "send") sendSpy.mockRejectedValueOnce(REJECTION);
      else sendSpy.mockResolvedValueOnce({ ...makeRun("error"), wait: async () => ({ status: "error", error: REJECTION }) });
      await adapter.prompt({ sessionId: session.sessionId, turnId: "first", prompt: TEXT });
      await expect(adapter.prompt({ sessionId: session.sessionId, turnId: "next", prompt: TEXT }))
        .resolves.toMatchObject({ stopReason: "end_turn", response: { effectiveModel: "composer-2.5" } });
      expect(sendSpy.mock.calls.map(call => call[1].model.id)).toEqual(["grok-4.7", "composer-2.5", "composer-2.5"]);
      expect(notices()).toHaveLength(2);
      for (const notice of notices()) expect(notice).toMatchObject({
        role: "agent", phase: "commentary", text: "Model fallback to composer-2.5 because grok-4.7 isn't available for this account",
        modelFallback: { provider: "cursor", fromModel: "grok-4.7", toModel: "composer-2.5", scope: "local", reason: "unavailable" },
      });
      expect(ENV.CURSOR_MODEL).toBe("grok-4.7");
      const initialize = await adapter.initialize();
      expect(initialize._meta?.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ value: "grok-4.7", selectable: false }),
        expect.objectContaining({ value: "composer-2.5", selectable: true }),
      ]));
      expect(modelsForAgent("cursor", initialize).find(model => model.value === "grok-4.7")?.selectable).toBe(false);
      expect(modelChoicesFor("cursor", initialize).find(model => model.model === "grok-4.7")?.availability).toBe("unavailable");
    } finally { await adapter.dispose(); }
  });

  it.each(["newSession", "loadSession"] as const)("recovers a registry rejection during %s and retains the notice on later turns", async method => {
    const { adapter, notices } = setup();
    const attempt = method === "newSession" ? createSpy : resumeSpy;
    attempt.mockRejectedValueOnce(REJECTION);
    try {
      const options = { cwd: "/tmp/proj", env: ENV, executionId: "registry" };
      if (method === "newSession") await adapter.newSession(options);
      else await adapter.loadSession({ ...options, sessionId: "saved-native-agent" });
      expect(attempt.mock.calls.map(call => call[method === "newSession" ? 0 : 1].model.id))
        .toEqual(["grok-4.7", "composer-2.5"]);
      await adapter.prompt({ sessionId: "registry", prompt: TEXT });
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toMatchObject({ modelFallback: { provider: "cursor", toModel: "composer-2.5", scope: "local", reason: "unavailable" } });
    } finally { await adapter.dispose(); }
  });

  it.each(["newSession", "loadSession"] as const)("reopens a denied registry choice through %s without submitting it again", async method => {
    const { adapter, notices } = setup();
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      sendSpy.mockRejectedValueOnce(REJECTION);
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      const options = { cwd: "/tmp/proj", env: ENV, executionId: "reopened" };
      if (method === "newSession") await adapter.newSession(options);
      else await adapter.loadSession({ ...options, sessionId: "saved-native-agent" });
      const attempt = method === "newSession" ? createSpy : resumeSpy;
      expect(attempt.mock.calls.at(-1)?.[method === "newSession" ? 0 : 1].model.id).toBe("composer-2.5");
      await adapter.prompt({ sessionId: "reopened", prompt: TEXT });
      expect(sendSpy.mock.calls.at(-1)?.[1].model.id).toBe("composer-2.5");
      expect(notices()).toHaveLength(2);
    } finally { await adapter.dispose(); }
  });

  it("keeps exact-model sends, creation and resume refusing a cached denial", async () => {
    const { adapter, notices } = setup();
    const env = { ...ENV, ZEROS_REQUIRE_EXACT_MODEL: "1" };
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env });
      sendSpy.mockRejectedValueOnce(REJECTION);
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toBeDefined();
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toThrow(/"[^"]+" is unavailable; model substitution is disabled/);
      await expect(adapter.newSession({ cwd: "/tmp/proj", env })).rejects.toThrow(/substitution is disabled/);
      await expect(adapter.loadSession({ sessionId: "saved", cwd: "/tmp/proj", env })).rejects.toThrow(/substitution is disabled/);
      expect(sendSpy).toHaveBeenCalledOnce();
      expect(createSpy).toHaveBeenCalledOnce();
      expect(resumeSpy).not.toHaveBeenCalled();
      expect(notices()).toEqual([]);
    } finally { await adapter.dispose(); }
  });

  it("keeps an actionable error when no confirmed retry model exists", async () => {
    const { adapter, notices } = setup();
    modelsListSpy.mockResolvedValue([MODELS[0]]);
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      sendSpy.mockRejectedValueOnce(REJECTION);
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toBeDefined();
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toMatchObject({
        failure: { kind: "protocol-error", advice: expect.stringContaining("choose another model") },
      });
      expect(sendSpy).toHaveBeenCalledOnce();
      expect(notices()).toEqual([]);
    } finally { await adapter.dispose(); }
  });

  it("retries the requested model after denial expiry while the next catalog read is held", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { adapter } = setup();
    let release!: (models: typeof MODELS) => void;
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      sendSpy.mockRejectedValueOnce(REJECTION);
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.find(model => model.value === "grok-4.7")?.selectable).toBe(false));
      modelsListSpy.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      now += ACCOUNT_MODEL_TTL_MS;
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).resolves.toMatchObject({ stopReason: "end_turn" });
      expect(sendSpy.mock.calls.map(call => call[1].model.id)).toEqual(["grok-4.7", "composer-2.5", "grok-4.7"]);
      release(MODELS);
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.find(model => model.value === "grok-4.7")?.selectable).toBe(true));
    } finally { release?.(MODELS); await adapter.dispose(); }
  });
});

describe("CursorSdkAdapter — registry settings recovery", () => {
  // Observed 2026-10-14…17 on a Local account: every Grok 4.7 Extra High run
  // ended with this refusal, while the same id had run with other settings.
  const SETTINGS_REJECTION = 'AI Model Not Found Invalid parameters for registry model: "grok-4.7"';
  const context = { id: "context", value: "500k" };
  const effort = (value: string) => ({ id: "reasoning_effort", value });
  const fast = (value: boolean) => ({ id: "fast", value: String(value) });
  const GROK = {
    id: "grok-4.7",
    displayName: "Grok 4.7",
    parameters: [
      { id: "context", values: [{ value: "256k" }, { value: "500k" }] },
      { id: "reasoning_effort", values: ["low", "medium", "high", "xhigh"].map((value) => ({ value })) },
      { id: "fast", values: [{ value: "false" }, { value: "true" }] },
    ],
    variants: [
      { displayName: "Grok 4.7 High Fast", isDefault: true, params: [context, effort("high"), fast(true)] },
      { displayName: "Grok 4.7 Extra High Fast", params: [context, effort("xhigh"), fast(true)] },
    ],
  };
  const ENV = { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7", ZEROS_THINKING_EFFORT: "xhigh", ZEROS_FAST_MODE: "0" };
  const key = (params?: { id: string; value: string }[]) =>
    (params ?? []).map((p) => `${p.id}=${p.value}`).sort().join(",");
  function setup(accepts: (model: { id: string; params?: { id: string; value: string }[] }) => boolean) {
    modelsListSpy.mockResolvedValue([
      GROK, { id: "composer-2" }, { id: "composer-2.5" }, { id: "default", aliases: ["auto"] },
    ]);
    sendSpy.mockImplementation(async (_message, options) => accepts(options.model)
      ? makeRun()
      : { ...makeRun("error"), wait: async () => ({ status: "error", error: SETTINGS_REJECTION }) });
    const ctx = makeCtx();
    let messages: AgentMessage[] = [];
    ctx.emit.onSessionUpdate = (_agent, event) => { messages = applyUpdate(messages, event); };
    return {
      adapter: new CursorSdkAdapter(ctx),
      notices: () => messages.filter((message) => message.kind === "text" && message.modelFallback),
    };
  }

  it("keeps Grok 4.7 on Cursor's closest advertised settings and reuses them next turn", async () => {
    const advertised = new Set(GROK.variants.map((variant) => key(variant.params)));
    const { adapter, notices } = setup((model) => model.id !== "grok-4.7" || advertised.has(key(model.params)));
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      await expect(adapter.prompt({ sessionId: session.sessionId, turnId: "one", prompt: TEXT }))
        .resolves.toMatchObject({ stopReason: "end_turn", response: { effectiveModel: "grok-4.7" } });
      await adapter.prompt({ sessionId: session.sessionId, turnId: "two", prompt: TEXT });
      expect(sendSpy.mock.calls.map((call) => call[1].model.id)).toEqual(["grok-4.7", "grok-4.7", "grok-4.7"]);
      expect(sendSpy.mock.calls.map((call) => key(call[1].model.params))).toEqual([
        key([context, effort("xhigh"), fast(false)]),
        key([context, effort("xhigh"), fast(true)]),
        key([context, effort("xhigh"), fast(true)]),
      ]);
      expect(notices()).toHaveLength(2);
      expect(notices()[0]).toMatchObject({
        text: "Model fallback to grok-4.7 Extra High Fast because Cursor rejected Extra High",
        modelFallback: {
          provider: "cursor", fromModel: "grok-4.7", toModel: "grok-4.7", scope: "local", reason: "settings",
          fromSettings: { effort: "xhigh", fast: false }, toSettings: { effort: "xhigh", fast: true },
        },
      });
      // Refused settings are not a refusal of the model for this account.
      const initialize = await adapter.initialize();
      expect(initialize._meta?.models?.find((model) => model.value === "grok-4.7")?.selectable).toBe(true);
    } finally { await adapter.dispose(); }
  });

  it("falls back to a curated model only after every advertised Grok setting is refused", async () => {
    const { adapter, notices } = setup((model) => model.id !== "grok-4.7");
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      await expect(adapter.prompt({ sessionId: session.sessionId, turnId: "one", prompt: TEXT }))
        .resolves.toMatchObject({ response: { effectiveModel: "composer-2.5" } });
      expect(sendSpy.mock.calls.map((call) => [call[1].model.id, key(call[1].model.params)])).toEqual([
        ["grok-4.7", key([context, effort("xhigh"), fast(false)])],
        ["grok-4.7", key([context, effort("xhigh"), fast(true)])],
        ["grok-4.7", key([context, effort("high"), fast(true)])],
        ["grok-4.7", ""],
        ["composer-2.5", ""],
      ]);
      expect(notices()).toEqual([expect.objectContaining({
        text: "Model fallback to composer-2.5 because grok-4.7 isn't available for this account",
        modelFallback: expect.objectContaining({ fromModel: "grok-4.7", toModel: "composer-2.5", reason: "unavailable" }),
      })]);
      expect((await adapter.initialize())._meta?.models?.find((model) => model.value === "grok-4.7")?.selectable).toBe(false);
      // The next turn goes straight to the curated fallback.
      await adapter.prompt({ sessionId: session.sessionId, turnId: "two", prompt: TEXT });
      expect(sendSpy.mock.calls.at(-1)?.[1].model).toEqual({ id: "composer-2.5" });
    } finally { await adapter.dispose(); }
  });

  it.each(["throw", "terminal"] as const)("retries the original settings when a cached substitute stops working (%s)", async (failure) => {
    const requested = key([context, effort("xhigh"), fast(false)]);
    const substitute = key([context, effort("xhigh"), fast(true)]);
    let originalWorks = false;
    const { adapter } = setup((model) => model.id !== "grok-4.7" || key(model.params) === (originalWorks ? requested : substitute));
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      await adapter.prompt({ sessionId: session.sessionId, turnId: "one", prompt: TEXT });
      expect(sendSpy.mock.calls.map((call) => key(call[1].model.params))).toEqual([requested, substitute]);
      originalWorks = true;
      if (failure === "throw") {
        sendSpy.mockImplementation(async (_message, options) => {
          if (key(options.model.params) === substitute) throw new Error(SETTINGS_REJECTION);
          return makeRun();
        });
      }
      sendSpy.mockClear();
      const recovered = await adapter.prompt({ sessionId: session.sessionId, turnId: "two", prompt: TEXT });
      expect(recovered.response.effectiveModel).toBe("grok-4.7");
      expect(sendSpy.mock.calls.map((call) => key(call[1].model.params))).toEqual([substitute, requested]);
      expect((await adapter.initialize())._meta?.models?.find((model) => model.value === "grok-4.7")?.selectable).toBe(true);
      sendSpy.mockClear();
      await adapter.prompt({ sessionId: session.sessionId, turnId: "three", prompt: TEXT });
      expect(sendSpy.mock.calls.map((call) => key(call[1].model.params))).toEqual([requested]);
    } finally { await adapter.dispose(); }
  });

  it("walks the curated fallbacks in catalog order and never runs an uncurated model", async () => {
    const { adapter } = setup((model) => model.id === "default");
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT }))
        .resolves.toMatchObject({ response: { effectiveModel: "default" } });
      expect(sendSpy.mock.calls.map((call) => call[1].model.id))
        .toEqual(["grok-4.7", "grok-4.7", "grok-4.7", "grok-4.7", "composer-2.5", "default"]);
    } finally { await adapter.dispose(); }
  });

  it("retries the requested settings after the window instead of keeping the substitute forever", async () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const advertised = new Set(GROK.variants.map((variant) => key(variant.params)));
    const { adapter } = setup((model) => model.id !== "grok-4.7" || advertised.has(key(model.params)));
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      now += ACCOUNT_MODEL_TTL_MS;
      await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
      expect(sendSpy.mock.calls.map((call) => key(call[1].model.params))).toEqual([
        key([context, effort("xhigh"), fast(false)]),
        key([context, effort("xhigh"), fast(true)]),
        key([context, effort("xhigh"), fast(false)]),
        key([context, effort("xhigh"), fast(true)]),
      ]);
    } finally { await adapter.dispose(); }
  });

  it("exact-model mode never tries other settings or models", async () => {
    const { adapter, notices } = setup((model) => model.id !== "grok-4.7");
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: { ...ENV, ZEROS_REQUIRE_EXACT_MODEL: "1" } });
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toBeDefined();
      expect(sendSpy).toHaveBeenCalledOnce();
      expect(notices()).toEqual([]);
    } finally { await adapter.dispose(); }
  });
});

describe("CursorSdkAdapter — recovers when Cursor has retired the picked model", () => {
  // The real SDK wording, observed 2026-09-06 on a chat persisted on grok-4.5
  // after the account's catalog moved to grok-4.6. Discovery is detached from
  // the session path, so with no catalog yet the stale pick reaches the SDK.
  const REJECTION =
    "Cannot use this model: grok-4.5. Available models: default, grok-4.6, composer-2.5, composer-2, gpt-5.5. Use Cursor.models.list() to discover valid selections.";
  const ENV = { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.5" };

  it("keeps an account-rejected model unavailable while refresh returns the same registry entry", async () => {
    const models = [{ id: "grok-4.7", parameters: [] }, { id: "composer-2.5", parameters: [] }];
    modelsListSpy.mockResolvedValue(models);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.7", ZEROS_REQUIRE_EXACT_MODEL: "1",
      } });
      sendSpy.mockRejectedValueOnce(new Error('AI Model Not Found Invalid parameters for registry model: "grok-4.7"'));
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toBeDefined();
      await vi.waitFor(() => expect(modelsListSpy).toHaveBeenCalledTimes(2));
      expect((await adapter.initialize())._meta?.models).toEqual(expect.arrayContaining([
        expect.objectContaining({ value: "grok-4.7", selectable: false }),
        expect.objectContaining({ value: "composer-2.5", selectable: true }),
      ]));
      expect(sendSpy).toHaveBeenCalledOnce();
    } finally { await adapter.dispose(); }
  });

  it("exact model selection refuses an unsupported effort instead of silently using the default", async () => {
    modelsListSpy.mockResolvedValue([{ id: "grok-4.6", parameters: [{id: "effort", values: [{value: "low"}]}] }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6" } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.some(model => model.value === "grok-4.6")).toBe(true));
      createSpy.mockClear();
      await expect(adapter.newSession({ cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6", ZEROS_REQUIRE_EXACT_MODEL: "1", ZEROS_THINKING_EFFORT: "xhigh",
      } })).rejects.toBeDefined();
      expect(createSpy).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });

  it.each(["newSession", "loadSession"] as const)(
    "%s: exact model selection never substitutes after a provider rejection",
    async (stage) => {
      const attempt = stage === "newSession" ? createSpy : resumeSpy;
      attempt.mockRejectedValueOnce(new Error(REJECTION)).mockResolvedValue(fakeAgent);
      const adapter = new CursorSdkAdapter(makeCtx());
      try {
        modelsListSpy.mockRejectedValueOnce(new Error("catalog unavailable")).mockResolvedValue([{ id: "composer-2.5" }]);
        const options = { cwd: "/tmp/proj", env: { ...ENV, ZEROS_REQUIRE_EXACT_MODEL: "1" } };
        await expect(stage === "newSession"
          ? adapter.newSession(options)
          : adapter.loadSession({ ...options, sessionId: "prior-agent-id" }))
          .rejects.toBeDefined();
        expect(attempt).toHaveBeenCalledTimes(1);
        expect(sendSpy).not.toHaveBeenCalled();
        await vi.waitFor(() => expect(modelsListSpy).toHaveBeenCalledTimes(2));
      } finally { await adapter.dispose(); }
    },
  );

  it("exact model selection rejects a known unavailable pick before native creation", async () => {
    modelsListSpy.mockResolvedValue([{ id: "composer-2.5", displayName: "Composer" }]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      await adapter.newSession({ cwd: "/tmp/proj", env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "composer-2.5" } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.some(model => model.value === "composer-2.5")).toBe(true));
      createSpy.mockClear();
      await expect(adapter.newSession({ cwd: "/tmp/proj", env: { ...ENV, ZEROS_REQUIRE_EXACT_MODEL: "1" } })).rejects.toBeDefined();
      expect(createSpy).not.toHaveBeenCalled();
    } finally { await adapter.dispose(); }
  });

  it.each(["throw", "terminal"])("exact model selection never retries a %s prompt rejection on another model", async (failure) => {
    modelsListSpy.mockResolvedValue([
      { id: "grok-4.6", displayName: "Grok", parameters: [{ id: "effort", values: [{value: "xhigh"}] }] },
      { id: "composer-2.5", displayName: "Composer" },
      { id: "composer-2", displayName: "Composer 2" },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());
    try {
      const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: {
        CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6",
        ZEROS_REQUIRE_EXACT_MODEL: "1", ZEROS_THINKING_EFFORT: "xhigh",
      } });
      await vi.waitFor(async () => expect((await adapter.initialize())._meta?.models?.some(model => model.value === "composer-2")).toBe(true));
      const rejection = new Error("Cannot use this model: grok-4.6. Available models: composer-2.5.");
      if (failure === "throw") sendSpy.mockRejectedValueOnce(rejection);
      else sendSpy.mockResolvedValueOnce({ ...makeRun("error"), wait: async () => ({ status: "error", error: { code: "invalid_model", message: rejection.message } }) });
      modelsListSpy.mockResolvedValue([{ id: "composer-2.5" }]);
      await expect(adapter.prompt({ sessionId: session.sessionId, prompt: TEXT })).rejects.toBeDefined();
      await vi.waitFor(() => expect(modelsListSpy).toHaveBeenCalledTimes(2));
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0][1].model).toMatchObject({ id: "grok-4.6", params: expect.arrayContaining([{id: "effort", value: "xhigh"}]) });
    } finally { await adapter.dispose(); }
  });

  it("newSession: retries Agent.create once on a model the account lists", async () => {
    createSpy
      .mockReset()
      .mockRejectedValueOnce(new Error(REJECTION))
      .mockResolvedValue(fakeAgent);
    const adapter = new CursorSdkAdapter(makeCtx());

    const { session } = await adapter.newSession({ cwd: "/tmp/proj", env: ENV });

    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(createSpy.mock.calls[0][0]).toMatchObject({
      model: { id: "grok-4.5" },
    });
    // The rejection's own list seeds the catalog: prefer a concrete Composer
    // model over Auto when the account offers both.
    expect(createSpy.mock.calls[1][0]).toMatchObject({
      model: { id: "composer-2.5" },
    });
    // The session keeps the recovered model for its turns.
    await adapter.prompt({ sessionId: session.sessionId, prompt: TEXT });
    const [, sendOpts] = sendSpy.mock.calls[0];
    expect(sendOpts.model).toEqual({ id: "composer-2.5" });
  });

  it("loadSession: retries Agent.resume once instead of failing the reopen", async () => {
    resumeSpy
      .mockReset()
      .mockRejectedValueOnce(new Error(REJECTION))
      .mockResolvedValue(fakeAgent);
    const adapter = new CursorSdkAdapter(makeCtx());

    const res = await adapter.loadSession({
      sessionId: "prior-agent-id",
      cwd: "/tmp/proj",
      env: ENV,
    });

    expect(resumeSpy).toHaveBeenCalledTimes(2);
    expect(resumeSpy.mock.calls[1][0]).toBe("prior-agent-id");
    expect(resumeSpy.mock.calls[1][1]).toMatchObject({
      model: { id: "composer-2.5" },
    });
    // A model rejection is not a missing agent: no fresh agent is seeded.
    expect(createSpy).not.toHaveBeenCalled();
    expect(res).toMatchObject({ resumedFresh: false });
  });

  it.each(["newSession", "loadSession"] as const)(
    "%s: recovers with Auto when it is the only model the account lists",
    async (method) => {
      const attempt = method === "newSession" ? createSpy : resumeSpy;
      attempt
        .mockReset()
        .mockRejectedValueOnce(
          new Error(
            "Cannot use this model: grok-4.5. Available models: default.",
          ),
        )
        .mockResolvedValue(fakeAgent);
      const adapter = new CursorSdkAdapter(makeCtx());

      if (method === "newSession") {
        await adapter.newSession({ cwd: "/tmp/proj", env: ENV });
      } else {
        await adapter.loadSession({
          sessionId: "prior-agent-id",
          cwd: "/tmp/proj",
          env: ENV,
        });
      }

      expect(attempt).toHaveBeenCalledTimes(2);
      const options = attempt.mock.calls[1][method === "newSession" ? 0 : 1];
      expect(options.model).toEqual({ id: "default" });
    },
  );

  it("does not retry — or reclassify — a failure that is not about the model", async () => {
    createSpy.mockReset().mockRejectedValue(new Error("401 Unauthorized"));
    const adapter = new CursorSdkAdapter(makeCtx());

    await expect(
      adapter.newSession({ cwd: "/tmp/proj", env: ENV }),
    ).rejects.toMatchObject({ failure: { kind: "auth-required" } });
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("gives up after one retry and tells the user which model to change", async () => {
    createSpy.mockReset().mockRejectedValue(new Error(REJECTION));
    const adapter = new CursorSdkAdapter(makeCtx());

    await expect(
      adapter.newSession({ cwd: "/tmp/proj", env: ENV }),
    ).rejects.toMatchObject({
      failure: {
        kind: "protocol-error",
        stage: "newSession",
        advice: expect.stringContaining('"grok-4.5"'),
      },
    });
    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it("still trusts a live catalog that DOES offer the pick (no spurious retry)", async () => {
    modelsListSpy.mockResolvedValue([
      { id: "grok-4.6", displayName: "Grok 4.6", parameters: [] },
      { id: "composer-2.5", displayName: "Composer 2.5" },
    ]);
    const adapter = new CursorSdkAdapter(makeCtx());

    await adapter.newSession({
      cwd: "/tmp/proj",
      env: { CURSOR_API_KEY: "key_test", CURSOR_MODEL: "grok-4.6" },
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy.mock.calls[0][0]).toMatchObject({
      model: { id: "grok-4.6" },
    });
  });
});
