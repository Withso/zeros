import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ClaudeDriver } from "../driver";
import { harness, input, result, text } from "./fake-query";

// Test-only Local import. Cloud's production driver remains standalone.
const localPath = fileURLToPath(new URL("../../../../../desktop/src/engine/agents/adapters/claude-sdk/adapter.ts", import.meta.url));
const { ClaudeSdkAdapter } = await import(localPath);
// A Local adapter with no host policy, as a Local chat has.
const local = Object.assign(Object.create(ClaudeSdkAdapter.prototype), { ctx: {} });
const knobs = (settings: Record<string, unknown>) => Object.fromEntries(Object.entries(settings)
  .filter(([key]) => ["effortLevel", "fastMode", "ultracode"].includes(key)));

it.each([undefined, "", "low", " medium ", "high", "xhigh", "ultracode", "max", "unknown"])("matches Local's initial and live settings for effort %s with Fast on and off", async effort => {
  const h = harness(), driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: {} });
  const expected = (fast: boolean) => knobs(local.buildFlagSettings({ env: {
    ...(effort !== undefined ? { ZEROS_THINKING_EFFORT: effort } : {}), ...(fast ? { ZEROS_FAST_MODE: "1" } : {}),
  } }));
  try {
    await driver.open({ ...input, effort, fast: true });
    const turn = driver.prompt(text("one")), query = h.queries[0], sent = await query.read();
    expect(query.args.options.settings).toEqual(expected(true));
    for (const fast of [false, true]) {
      await driver.updateConfig({ effort, fast });
      expect(query.flagSettings.at(-1)).toEqual({ ...expected(fast), ...(!effort?.trim() ? { effortLevel: null } : {}) });
    }
    query.push(result(sent.uuid)); await turn;
    expect(h.queries).toHaveLength(1);
  } finally { await driver.dispose(); }
});

it.each([["Learning", { outputStyle: "Learning" }], [undefined, {}]] as const)("starts Claude with output style %s like Local", async (outputStyle, expected) => {
  const h = harness(), driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: {} });
  try {
    await driver.open({ ...input, ...(outputStyle ? { outputStyle } : {}) });
    const turn = driver.prompt(text("one")), query = h.queries[0], sent = await query.read();
    const settings = query.args.options.settings as Record<string, unknown>;
    expect(Object.fromEntries(Object.entries(settings).filter(([key]) => key === "outputStyle"))).toEqual(expected);
    await driver.updateConfig({ fast: false });
    expect(query.flagSettings.at(-1)).not.toHaveProperty("outputStyle");
    query.push(result(sent.uuid)); await turn;
  } finally { await driver.dispose(); }
});

it("starts Claude with the auto-compact window like Local, then sends only changes and clears it on Default", async () => {
  const h = harness(), driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: {} });
  const localWindow = (window?: string) => local.buildFlagSettings({ env: window ? { ZEROS_CLAUDE_AUTO_COMPACT_WINDOW: window } : {} }).autoCompactWindow;
  try {
    await driver.open({ ...input, autoCompactWindow: 150_000 });
    const turn = driver.prompt(text("one")), query = h.queries[0], sent = await query.read();
    expect((query.args.options.settings as Record<string, unknown>).autoCompactWindow).toBe(localWindow("150000"));
    await driver.updateConfig({ fast: false, autoCompactWindow: 150_000 });
    expect(query.flagSettings.at(-1)).not.toHaveProperty("autoCompactWindow");
    await driver.updateConfig({ fast: false, autoCompactWindow: 300_000 });
    expect(query.flagSettings.at(-1)).toHaveProperty("autoCompactWindow", 300_000);
    await driver.updateConfig({ fast: false });
    expect(query.flagSettings.at(-1)).toHaveProperty("autoCompactWindow", null);
    expect(localWindow()).toBeUndefined();
    query.push(result(sent.uuid)); await turn;
    expect(h.queries).toHaveLength(1);
  } finally { await driver.dispose(); }
});
