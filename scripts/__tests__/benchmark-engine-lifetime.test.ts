import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  benchmarkOptions,
  engineEnvironment,
  launchTimings,
  readSnapshot,
  summarize,
  summarizeRuns,
  verifyHistory,
} from "../load/benchmark-engine-lifetime.mjs";

function historyWindow() {
  return Array.from({ length: 200 }, (_, index) => {
    const id = 1801 + index;
    const role = id % 2 ? "user" : "assistant";
    return {
      msgId: "message-" + id, kind: "text", createdAt: id,
      payload: JSON.stringify({ role, text: "Synthetic Local message " + id }),
    };
  });
}

describe("engine lifetime benchmark", () => {
  it("bounds launches and never accepts a caller's profile", () => {
    for (const samples of ["0", "-1", "1.2", "21", "Infinity"]) {
      expect(() => benchmarkOptions(["--samples", samples])).toThrow();
    }
    expect(benchmarkOptions(["--samples", "3"]).samples).toBe(3);
    expect(() => benchmarkOptions(["--data-dir", "/existing"])).toThrow();
    expect(() => benchmarkOptions(["--reference", ""])).toThrow();
    const env = engineEnvironment("/fixture");
    expect(env).toMatchObject({
      HOME: "/fixture/home", TMPDIR: "/fixture/tmp",
      ZEROS_DATA_DIR: "/fixture/data", ZEROS_WORKSPACES_DIR: "/fixture/workspaces",
      ZEROS_USER_SETTINGS_DIR: "/fixture/settings", ZEROS_REQUIRE_ACCOUNT: "0",
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    });
    expect(env).not.toHaveProperty("ZEROS_LEGACY_AGENT_DB");
    expect(env).not.toHaveProperty("GIT_DIR");
  });

  it.skipIf(process.platform === "win32")("discards a failed seed and never forwards engine output", () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-launch-"));
    try {
      mkdirSync(join(dir, "dist-engine"));
      const watch = join(dir, "apps/desktop/src/engine/git");
      mkdirSync(watch, { recursive: true });
      writeFileSync(join(watch, "watch-host.cjs"), "");
      writeFileSync(join(dir, "dist-engine/cli.js"), `
        const fs = require("node:fs");
        fs.writeFileSync(__dirname + "/observed", process.env.ZEROS_DATA_DIR);
        console.error("child diagnostic");
        process.exit(1);
      `);
      const script = fileURLToPath(new URL("../load/benchmark-engine-lifetime.mjs", import.meta.url));
      const result = spawnSync(process.execPath, [script, "--bundle", "--candidate", dir], {
        encoding: "utf8", timeout: 10_000, env: { ZEROS_DATA_DIR: dir },
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("candidate / seed / startup");
      expect(result.stderr).not.toContain("child diagnostic");
      expect(result.stdout).toBe("");
      const data = readFileSync(join(dir, "dist-engine/observed"), "utf8");
      expect(data).not.toBe(dir);
      expect(existsSync(data)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the actual number of launches and individual reads, including outliers", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({
      healthy: 20 - i, history: [2, i ? 4 : 500],
    }));
    expect(summarize(rows)).toEqual({
      healthy: { n: 20, p50Ms: 10, p95Ms: 19, maxMs: 20 },
      history: { n: 40, p50Ms: 2, p95Ms: 4, maxMs: 500 },
    });
  });

  it("times the ready line independently of late launch authority and the verified health response", () => {
    const marks = { start: 100, output: 112, authority: 170, ready: 160, healthy: 181, firstRead: 196, diagnostic: "private" };
    expect(launchTimings(marks)).toEqual({
      spawnToFirstOutput: 12, spawnToAuthority: 70, spawnToReady: 60,
      spawnToHealthy: 81, spawnToFirstRead: 96,
      firstOutputToReady: 48, readyToHealthy: 21, healthyToFirstRead: 15, readyToFirstRead: 36,
    });
    expect(launchTimings({ ...marks, authority: 135 }).spawnToReady).toBe(60);
    for (const invalid of [{ authority: 182 }, { ready: 111 }, { firstRead: 180 }, { output: NaN }, { firstRead: Infinity }]) {
      expect(() => launchTimings({ ...marks, ...invalid })).toThrow();
    }
  });

  it("pairs matching launches before computing percentiles and preserves late outliers", () => {
    const run = (order: number, ready: number) => ({
      order, reload: 12, stop: 10,
      startup: launchTimings({ start: 0, output: 10, authority: 50, ready, healthy: ready + 2, firstRead: ready + 5 }),
    });
    const ref = "reference/empty/cold", cand = "candidate/empty/cold";
    const reference = [run(1, 100), run(4, 300), run(5, 200)];
    const candidate = [run(2, 105), run(3, 290), run(6, 500)];
    const { groups, launches, paired } = summarizeRuns({ [ref]: reference, [cand]: candidate });
    expect(groups).toEqual({
      [ref]: expect.any(Object),
      [cand]: {
        spawnToHealthy: expect.any(Object), reload: expect.any(Object), stop: expect.any(Object),
        spawnToFirstRead: { n: 3, p50Ms: 295, p95Ms: 505, maxMs: 505 },
      },
    });
    expect(launches).toMatchObject({
      [cand]: {
        summary: { readyToFirstRead: { p95Ms: 5 } },
        samples: [
          { sample: 1, order: 2, ms: { spawnToReady: 105 } },
          { sample: 2, order: 3, ms: { spawnToReady: 290 } },
          { sample: 3, order: 6, ms: { spawnToReady: 500 } },
        ],
      },
    });
    expect(paired).toMatchObject({ "empty/cold": { spawnToReady: { n: 3, p50Ms: 5, p95Ms: 300, maxMs: 300 } } });
    expect(summarizeRuns({ [ref]: candidate, [cand]: reference }).paired)
      .toMatchObject({ "empty/cold": { spawnToReady: { p50Ms: -5 } } });
    expect(summarizeRuns({ [cand]: candidate }).paired).toEqual({});
    expect(() => summarizeRuns({ [ref]: reference, [cand]: candidate.slice(1) })).toThrow();
  });

  it("checks the workspace, checkout and exact chat on every connection", async () => {
    const responses: Record<string, unknown> = {
      "workspace.list": { workspaces: [{ id: "local-main" }] },
      "file.read": { content: "engine benchmark\n" },
      "chats.list": { chats: [] },
      "messages.window": { messages: historyWindow() },
    };
    const read = (populated: boolean) => readSnapshot(async (op: string) => responses[op], "/repo", populated);
    await read(false);
    await expect(read(true)).rejects.toThrow(/chat/);
    const chat = { id: "bench-chat", title: "Local history", folder: "/repo" };
    responses["chats.list"] = { chats: [chat] };
    await expect(read(false)).rejects.toThrow(/chat/);
    await read(true);
    chat.folder = "/different";
    await expect(read(true)).rejects.toThrow(/chat/);
    responses["file.read"] = { content: "" };
    await expect(read(true)).rejects.toThrow(/file/);
    responses["workspace.list"] = { workspaces: [{ id: "other" }] };
    await expect(read(true)).rejects.toThrow(/workspace/);
  });

  it("refuses missing, reordered or stale history even with the correct count", () => {
    const rows = historyWindow();
    verifyHistory(rows);
    expect(() => verifyHistory(rows.slice(1))).toThrow(/history/);
    expect(() => verifyHistory(rows.toReversed())).toThrow(/history/);
    rows[23].msgId = rows[22].msgId;
    expect(() => verifyHistory(rows)).toThrow(/history/);
    rows[23].msgId = "message-1824";
    rows[23].payload = rows[22].payload;
    expect(() => verifyHistory(rows)).toThrow(/history/);
  });
});
