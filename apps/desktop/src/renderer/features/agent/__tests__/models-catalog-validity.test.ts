// CI gate for the curated model catalog (catalogs/models-v1.json). Runs the
// SAME validator as `pnpm models:verify` (imported from the script) so a bad
// catalog edit fails the unit suite — structural errors, invalid effort levels,
// duplicate ids, dangling aliases, and the CLI-version gate that prevents
// shipping a silently-downgrading model (the Fable-5-on-2.1.162 class).

import { describe, expect, it } from "vitest";

import {
  validateCatalog,
  checkCliVersionGate,
  bundledClaudeCliVersion,
  checkModelIdsKnownToCli,
  knownClaudeModelIds,
} from "../../../../../../../scripts/models-verify.mjs";
import catalog from "../../../../../../../catalogs/models-v1.json";

describe("curated model catalog (catalogs/models-v1.json)", () => {
  it("passes structural + consistency validation (zero errors)", () => {
    const { errors } = validateCatalog(catalog);
    expect(errors).toEqual([]);
  });

  it("has no consistency warnings (every family wired, aliases resolve)", () => {
    const { warnings } = validateCatalog(catalog);
    expect(warnings).toEqual([]);
  });

  it("validates live-only model metadata instead of treating it as unknown", () => {
    const invalid = {
      ...catalog,
      families: {
        ...catalog.families,
        cursor: catalog.families.cursor.map((model, index) =>
          index === 0
            ? { ...model, description: 42, liveRequired: "yes" }
            : model,
        ),
      },
    };
    const { errors, warnings } = validateCatalog(invalid);
    expect(errors).toEqual([
      "families.cursor[0].description must be a string",
      "families.cursor[0].liveRequired must be a boolean",
    ]);
    expect(warnings).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining('unknown key "description"'),
        expect.stringContaining('unknown key "liveRequired"'),
      ]),
    );
  });

  it("lists only curated, cold-startable models as fallbacks", () => {
    // An adapter runs these on the user's behalf, so a fallback outside the
    // curated family (the retired hard-coded `composer-2`) or a liveRequired row
    // would put a model in the transcript that the picker never offers.
    expect(catalog.fallbacks.cursor).toEqual(["composer-2.5", "default"]);
    const invalid = {
      ...catalog,
      fallbacks: { cursor: ["composer-2", "grok-4.5", "default", "default"] },
    };
    expect(validateCatalog(invalid).errors).toEqual([
      'fallbacks.cursor[0] → "composer-2" is not a curated cursor model',
      'fallbacks.cursor[1] → "grok-4.5" is liveRequired and cannot be a fallback',
      'fallbacks.cursor[3] "default" is a duplicate',
    ]);
  });

  it("gates each Claude generation so none ever silently downgrades", () => {
    // BUILD-TIME gate only (models:verify --strict + this vitest): on an older
    // CLI it warns so we never ship a curated model the pinned CLI can't run.
    // There is no RUNTIME gate — modelsForAgent does NOT hide it (a runtime gate
    // made the model vanish the instant you selected it); see model-catalog.ts.
    const onOld = checkCliVersionGate(catalog, "2.1.162");
    expect(onOld.some((w) => w.includes("claude-fable-5"))).toBe(true);
    // 2.1.170 knows Fable but NOT Sonnet 5 (it silently ran Sonnet 4.6 —
    // the 2026-07-10 screenshot bug), so Sonnet 5 gates on >= 2.1.206.
    const on170 = checkCliVersionGate(catalog, "2.1.170");
    expect(on170.some((w) => w.includes('"claude-fable-5[1m]"'))).toBe(false);
    expect(on170.some((w) => w.includes("claude-sonnet-5"))).toBe(true);
    // 2.1.206 knows Fable + Sonnet 5 but NOT Opus 5: `claude-opus-5` is absent
    // from every agent SDK <= 0.3.218 (bisected 0.3.206…0.3.220 — first
    // appearance is 0.3.219 / CLI 2.1.219), so it gates on >= 2.1.219.
    const on206 = checkCliVersionGate(catalog, "2.1.206");
    expect(on206.some((w) => w.includes('"claude-sonnet-5[1m]"'))).toBe(false);
    expect(on206.some((w) => w.includes("claude-opus-5"))).toBe(true);
    // Official model docs require 2.1.257 for Fable 5.1. Earlier CLIs can
    // substitute another model, so the exact boundary stays executable here.
    const on254 = checkCliVersionGate(catalog, "2.1.254");
    expect(on254.some((w) => w.includes("claude-fable-5-1"))).toBe(true);
    for (const version of ["2.1.255", "2.1.256"])
      expect(checkCliVersionGate(catalog, version)).toContainEqual(
        expect.stringContaining('"claude-fable-5-1[1m]"'),
      );
    expect(checkCliVersionGate(catalog, "2.1.257")).toHaveLength(6);
    // Opus 5.5 arrived in 2.1.280; Sonnet 5.5 followed in 2.1.284.
    expect(checkCliVersionGate(catalog, "2.1.279")).toHaveLength(6);
    expect(checkCliVersionGate(catalog, "2.1.280")).toEqual([
      expect.stringContaining('"claude-fable-5-2[1m]"'),
      expect.stringContaining('"claude-opus-5-6[1m]"'),
      expect.stringContaining('"claude-sonnet-5-6[1m]"'),
      expect.stringContaining('"claude-sonnet-5-5[1m]"'),
      expect.stringContaining('"claude-haiku-5-5"'),
    ]);
    expect(checkCliVersionGate(catalog, "2.1.283")).toHaveLength(5);
    expect(checkCliVersionGate(catalog, "2.1.284")).toEqual([
      expect.stringContaining('"claude-fable-5-2[1m]"'),
      expect.stringContaining('"claude-opus-5-6[1m]"'),
      expect.stringContaining('"claude-sonnet-5-6[1m]"'),
      expect.stringContaining('"claude-haiku-5-5"'),
    ]);
    // Fable 5.2 arrived in 2.1.321.
    expect(checkCliVersionGate(catalog, "2.1.320")).toContainEqual(expect.stringContaining('"claude-fable-5-2[1m]"'));
    expect(checkCliVersionGate(catalog, "2.1.321")).not.toContainEqual(expect.stringContaining('"claude-fable-5-2[1m]"'));
    // Opus 5.6 and Sonnet 5.6 arrived in 2.1.354.
    expect(checkCliVersionGate(catalog, "2.1.353")).toEqual([
      expect.stringContaining('"claude-opus-5-6[1m]"'), expect.stringContaining('"claude-sonnet-5-6[1m]"'),
    ]);
    expect(checkCliVersionGate(catalog, "2.1.354")).toEqual([]);
  });

  it("ships a catalog every model of which the PINNED SDK can actually run", () => {
    // THE load-bearing invariant, pinned against the REAL bundled CLI rather
    // than a hardcoded version so it keeps holding after any SDK bump.
    // Because minCliVersion is not enforced at runtime, a curated id the pinned
    // CLI doesn't know does NOT error — the CLI silently downgrades to an older
    // model while the picker still shows the new name. Adding a model therefore
    // REQUIRES bumping @anthropic-ai/claude-agent-sdk in the same change; this
    // test turns an incompatible catalog addition into an immediate CI failure.
    const bundled = bundledClaudeCliVersion();
    // Throw rather than `?? ""`: checkCliVersionGate short-circuits to [] on a
    // falsy version, so a defaulted string would make this assertion pass
    // vacuously — exactly the silence this test exists to prevent.
    if (!bundled)
      throw new Error(
        "@anthropic-ai/claude-agent-sdk is not installed — cannot verify the catalog against the pinned CLI",
      );
    expect(checkCliVersionGate(catalog, bundled)).toEqual([]);
  });

  describe("curated ids still EXIST in the pinned CLI (the retired-model direction)", () => {
    // The mirror image of the gate above, and the direction a version number
    // cannot express. `minCliVersion` catches a model too NEW for the pinned CLI;
    // nothing caught a model the CLI has DROPPED. Both produce the same
    // user-visible failure — the picker offers it, no runtime check hides it, and
    // the CLI silently downgrades — but retiring an id bumps no version, so the
    // only source of truth is the binary's own accepted-id list.
    const ids = knownClaudeModelIds();

    it("scans a plausible id set off the real binary (the gate is not inert)", () => {
      // Asserted, not assumed. The string table of a `bun --compile` blob is
      // stored in the clear today; if that ever changes the scan finds nothing
      // and the gate below passes vacuously. A gate that cannot fail is the exact
      // defect this whole check was written against — so prove it can see.
      if (!ids)
        throw new Error(
          "the Claude platform binary did not resolve — cannot verify curated ids against the pinned CLI",
        );
      expect(ids.size).toBeGreaterThan(8);
      // Spot-check an id that has shipped for many versions: proves the scan is
      // reading the model list, not just matching arbitrary strings.
      expect(ids.has("claude-haiku-4-5")).toBe(true);
    });

    it("curates no id the pinned CLI has never heard of", () => {
      expect(checkModelIdsKnownToCli(catalog, ids).missing).toEqual([]);
    });

    it("FLAGS a retired id — the negative control", () => {
      // Without this, "missing is empty" is unfalsifiable: it reads identically
      // whether the check works or silently matches everything.
      const retired = {
        ...catalog,
        families: {
          ...catalog.families,
          claude: [
            ...catalog.families.claude,
            { value: "claude-retired-9[1m]", label: "Retired 9" },
          ],
        },
      };
      const { missing } = checkModelIdsKnownToCli(retired, ids);
      expect(missing).toHaveLength(1);
      expect(missing[0]).toContain("claude-retired-9");
    });

    it("reports an INCONCLUSIVE scan rather than flagging every model as removed", () => {
      // The safety valve. A binary whose ids can no longer be extracted must not
      // read as "Anthropic deleted its entire model list" — five simultaneous
      // false reds is how a check earns itself a `continue-on-error`.
      const { missing, notes } = checkModelIdsKnownToCli(
        catalog,
        new Set(["claude-opus-4-8"]),
      );
      expect(missing).toEqual([]);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toContain("INCONCLUSIVE");
    });
  });

  it("curates the October Claude family newest-first without retiring saved generations", () => {
    const values = catalog.families.claude.map((m) => m.value);
    for (const v of [
      "claude-fable-5-2[1m]",
      "claude-fable-5-1[1m]",
      "claude-fable-5[1m]",
      "claude-opus-5-6[1m]",
      "claude-opus-5-5[1m]",
      "claude-opus-5[1m]",
      "claude-opus-4-8[1m]",
      "claude-sonnet-5-6[1m]",
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5[1m]",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
    ]) {
      expect(values).toContain(v);
    }
    // Order is load-bearing: it drives the picker's display order. Opus 5 sits
    // directly
    // above the 4.8 it supersedes, so the list stays newest-first per family.
    expect(values).toEqual([
      "claude-fable-5-2[1m]",
      "claude-fable-5-1[1m]",
      "claude-fable-5[1m]",
      "claude-opus-5-6[1m]",
      "claude-opus-5-5[1m]",
      "claude-opus-5[1m]",
      "claude-opus-4-8[1m]",
      "claude-sonnet-5-6[1m]",
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5[1m]",
      "claude-haiku-5-5",
      "claude-haiku-4-5",
    ]);
    // Opus 4.8 is deliberately KEPT alongside Opus 5 (persisted picks + a
    // still-supported model), and `opus` still resolves to 4.8 on purpose so no
    // existing selection jumps a model generation. `opus-5` is additive.
    expect(catalog.aliases.claude["opus-5"]).toBe("claude-opus-5");
    expect(catalog.aliases.claude["opus"]).toBe("claude-opus-4-8");
    expect(catalog.aliases.claude["sonnet"]).toBe("claude-sonnet-5");
    expect(catalog.aliases.claude["opus-5.5"]).toBe("claude-opus-5-5");
    expect(catalog.aliases.claude["sonnet-5.5"]).toBe("claude-sonnet-5-5");
    expect(catalog.aliases.claude["opus-5.6"]).toBe("claude-opus-5-6");
    expect(catalog.aliases.claude["sonnet-5.6"]).toBe("claude-sonnet-5-6");
  });

  it("qualifies Haiku 5.5 without retargeting saved Haiku selections", () => {
    expect(catalog.version).toBeGreaterThanOrEqual(13);
    expect(catalog.families.claude.find(model => model.value === "claude-haiku-5-5")).toEqual({
      value: "claude-haiku-5-5", label: "Claude Haiku 5.5",
      effortLevels: ["low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium", supportsFast: false, minCliVersion: "2.1.293",
    });
    expect(catalog.aliases.claude).toMatchObject({
      haiku: "claude-haiku-4-5", "haiku-5.5": "claude-haiku-5-5",
    });
    expect(checkCliVersionGate(catalog, "2.1.292")).toContainEqual(expect.stringContaining('"claude-haiku-5-5"'));
    expect(checkCliVersionGate(catalog, "2.1.293")).not.toContainEqual(expect.stringContaining('"claude-haiku-5-5"'));
  });

  it("qualifies GPT-6.1 Terra immediately after Sol with the full native effort ladder", () => {
    const rows = catalog.families.codex;
    const sol = rows.findIndex(model => model.value === "gpt-6.1-sol");
    expect(rows[sol + 1]).toEqual({
      value: "gpt-6.1-terra", label: "GPT-6.1 Terra",
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      defaultEffort: "max", supportsFast: true,
    });
    expect(catalog.defaultFavorites.codex).toBe("gpt-6.1-sol");
    expect(catalog.aliases.codex).toEqual({});
  });

  it.each(["unsupported", "ultracode", 42])("rejects an invalid or off-ladder default effort: %s", defaultEffort => {
    const invalid = { ...catalog, families: { claude: [{
      value: "claude-haiku-5-5", label: "Haiku 5.5",
      effortLevels: ["low", "medium", "high", "xhigh", "max"], defaultEffort,
    }] } };
    expect(validateCatalog(invalid).errors).toContainEqual(expect.stringContaining("defaultEffort"));
  });

  it("curates GPT-6 Astra and Cursor Auto / Grok 4.6 without dropping compatibility rows", () => {
    const codex = catalog.families.codex.map((m) => m.value);
    for (const v of [
      "gpt-6-astra",
      "gpt-6.1-sol",
      "gpt-6-sol",
      "gpt-6-luna",
      "gpt-6.2-sol",
      "gpt-6.2-astra",
      "gpt-6.3-astra",
      "gpt-daybreak-blue-latest",
      "gpt-daybreak-red-latest",
    ]) {
      expect(codex).toContain(v);
    }
    expect(codex.some(value => value.startsWith("gpt-5"))).toBe(false);
    const cursor = catalog.families.cursor.map((m) => m.value);
    // The curated Grok base is the level-free grok-4.5
    // so the effort pill can id-swap it to grok-4.5-thinking-{low|medium|high}
    // / grok-4.5-{level} (applyCursorReasoning; the bare base completes to
    // grok-4.5-xhigh when no level applies). The previously-curated
    // grok-4.5-xhigh lives in the aliases table so persisted picks resolve.
    expect(cursor.slice(0, 5)).toEqual(["default", "grok-4.7", "grok-4.6", "composer-2.5", "grok-4.5"]);
    // Cursor's third-party models follow the Grok rows and appear only when
    // the account's live catalog confirms the exact id.
    for (const row of catalog.families.cursor.slice(5)) expect(row).toMatchObject({ liveRequired: true, effortLevels: [], supportsFast: false });
    expect(cursor.slice(5)).toEqual([
      "claude-fable-5-2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5",
      "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.1-terra", "gpt-6-astra", "gpt-6-sol", "gpt-6-luna",
      "gemini-4-argon", "gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen", "muse-wonder",
    ]);
    expect(catalog.families.cursor[0]).toMatchObject({
      value: "default",
      label: "Auto",
      effortLevels: [],
      supportsFast: true,
    });
    expect(catalog.families.cursor[0]).not.toHaveProperty("liveRequired");
    expect(catalog.aliases.cursor.auto).toBe("default");
    expect(catalog.aliases.cursor["grok-4.5-xhigh"]).toBe("grok-4.5");
    const byFamily = Object.fromEntries(
      Object.entries(catalog.families).map(([family, models]) => [
        family,
        Object.fromEntries(models.map((model) => [model.value, model])),
      ]),
    );
    expect(byFamily.claude["claude-fable-5-2[1m]"]).toMatchObject({
      label: "Claude Fable 5.2",
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      defaultEffort: "medium",
      supportsFast: true,
      minCliVersion: "2.1.321",
    });
    // Claude Code 2.1.337 resolves its own `fable` alias to Fable 5.2; saved
    // concrete Fable 5 and 5.1 selections keep their own rows.
    expect(catalog.aliases.claude).toMatchObject({ fable: "claude-fable-5-2", "fable-5.2": "claude-fable-5-2", "fable-5.1": "claude-fable-5-1" });
    expect(byFamily.claude["claude-fable-5[1m]"]).toMatchObject({ label: "Claude Fable 5" });
    expect(byFamily.claude["claude-fable-5-1[1m]"]).toMatchObject({
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      supportsFast: false,
      minCliVersion: "2.1.257",
    });
    expect(byFamily.codex["gpt-6-astra"]).toMatchObject({
      effortLevels: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      supportsFast: true,
    });
    expect(byFamily.cursor.default).toMatchObject({
      effortLevels: [],
      supportsFast: true,
    });
    expect(byFamily.cursor["grok-4.6"]).toMatchObject({
      effortLevels: ["low", "medium", "high", "xhigh"],
      supportsFast: true,
    });
    expect(byFamily.cursor["grok-4.5"]).toMatchObject({
      liveRequired: true,
      effortLevels: ["low", "medium", "high"],
      supportsFast: true,
    });
  });

  it("keeps context size OUT of every label (no '1M' in the dropdown)", () => {
    // 2026-07-25: labels used to end in " (1M)", which displayModelLabel
    // rendered as a trailing "1M". Removed because it was redundant for Claude
    // (everything but Haiku is 1M) and an unverifiable claim for Codex (the
    // curated 5.6 ids resolve to 256K in the attachment budget). Context size
    // now comes from the gauge, which reads the CLI's authoritative number.
    for (const [family, list] of Object.entries(catalog.families)) {
      for (const m of list as Array<{ value: string; label: string }>) {
        expect(m.label, `${family}/${m.value}`).not.toMatch(/\d+\s*[MK]\b/i);
        expect(m.label, `${family}/${m.value}`).not.toContain("(");
        expect("badge" in m ? m.badge : "").not.toBe("1M");
      }
    }
  });

  it("keeps the [1m] wire suffix on the ids even though labels dropped it", () => {
    // The suffix is the WIRE form written to ANTHROPIC_MODEL, not display text.
    // Stripping it alongside the labels would change what the CLI is asked to
    // run and break persisted chat selections.
    const values = catalog.families.claude.map((m) => m.value);
    expect(values.filter((v) => v.endsWith("[1m]"))).toEqual([
      "claude-fable-5-2[1m]",
      "claude-fable-5-1[1m]",
      "claude-fable-5[1m]",
      "claude-opus-5-6[1m]",
      "claude-opus-5-5[1m]",
      "claude-opus-5[1m]",
      "claude-opus-4-8[1m]",
      "claude-sonnet-5-6[1m]",
      "claude-sonnet-5-5[1m]",
      "claude-sonnet-5[1m]",
    ]);
  });

  it("gives Haiku an empty effort ladder (no toggle) and the right per-model fast flags", () => {
    // The flip-flop fix: capabilities are pinned in the catalog, not inferred.
    const claude = Object.fromEntries(
      catalog.families.claude.map((m) => [m.value, m]),
    );
    expect(claude["claude-haiku-4-5"].effortLevels).toEqual([]);
    expect(claude["claude-haiku-4-5"].supportsFast).toBe(false);
    // Fast: Opus 5 + Opus 4.8 yes; Fable 5 + Sonnet 5 no. Opus 5 carries
    // `fast_mode` in the bundled SDK's registry (capability-identical to 4.8),
    // which is why it takes 4.8's flag and not Fable/Sonnet's.
    expect(claude["claude-opus-5[1m]"].supportsFast).toBe(true);
    expect(claude["claude-opus-4-8[1m]"].supportsFast).toBe(true);
    expect(claude["claude-fable-5-1[1m]"].supportsFast).toBe(false);
    expect(claude["claude-fable-5[1m]"].supportsFast).toBe(false);
    expect(claude["claude-sonnet-5[1m]"].supportsFast).toBe(false);
    // Opus 5 gets the full Claude ladder (registry: effort + max_effort +
    // xhigh_effort), matching Fable 5 / Opus 4.8 / Sonnet 5.
    expect(claude["claude-opus-5[1m]"].effortLevels).toEqual([
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
      "ultracode",
    ]);
  });
});
