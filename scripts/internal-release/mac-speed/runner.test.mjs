import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argumentsFor, runTrials, hardStopMs } from "./runner.mjs";

test("requires a disposable Mac, a fixed commit for build and an owned session for measurement", () => {
  const sha = "c".repeat(40);
  const args = ["--disposable-mac", "build", sha];
  assert.deepEqual(argumentsFor(args, "darwin", 501), { action: "build", target: sha });
  for (const values of [[], ["--disposable-mac", "build", "main"], [...args, "extra"], ["--disposable-mac", "measure", "/"]])
    assert.throws(() => argumentsFor(values, "darwin", 501));
  assert.throws(() => argumentsFor(args, "linux", 501));
  assert.throws(() => argumentsFor(args, "darwin", 0));
  assert.equal(hardStopMs, 45 * 60_000);
});

async function fake(failure, deadline = 1000) {
  const report = { samples: [], warmups: [] };
  const folders = [];
  let count = 0;
  await runTrials(report, new AbortController(), (turn, signal) => {
    const folder = mkdtempSync(join(tmpdir(), "fake-speed-"));
    folders.push(folder);
    return {
      async measure() {
        if (++count === 6 && failure === "throw") throw new Error("private app failure");
        if (count === 6 && failure === "hang") return new Promise(() => {});
        signal.throwIfAborted();
        return { startMs: count, openMs: count, firstShortMs: count, returnShortMs: count, returnLongMs: count,
          legacyOpenMs: count, legacySwitchMs: count, idleMiB: turn.round ? count : undefined,
          fiveMinuteMiB: turn.idleMs === 300_000 ? count : undefined };
      },
      async close() { rmSync(folder, { recursive: true }); },
    };
  }, deadline);
  assert.ok(folders.every(folder => !existsSync(folder)));
  return report;
}

test("a failing fake app cleans up and leaves completed observations and missing results", async () => {
  const report = await fake("throw");
  assert.equal(report.ok, false);
  assert.equal(report.samples.length, 2);
  assert.equal(report.missing.length, 19);
  assert.ok(!JSON.stringify(report).includes("private app failure"));
});

test("a hung app cannot consume the rest of the session", async () => {
  const report = await fake("hang", 50);
  assert.equal(report.stage, "deadline");
  assert.equal(report.samples.length, 2);
  assert.equal(report.missing.length, 19);
  assert.equal(report.ok, false);
});

test("a full fake run stores raw observations, medians and three final memory samples", async () => {
  const report = await fake();
  assert.equal(report.ok, true);
  assert.equal(report.warmups.length, 3);
  assert.equal(report.samples.length, 21);
  assert.equal(report.samples.filter(row => row.fiveMinuteMiB !== undefined).length, 3);
  assert.ok(report.summary.default.C.openMs.median > 3);
  assert.deepEqual(report.missing, []);
});

test("the command reports invalid input as a single JSON failure before building or opening an app", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./run.mjs", import.meta.url)),
    "--disposable-mac", "measure", "/"], { encoding: "utf8" });
  assert.equal(child.status, 1);
  assert.equal(child.stdout.trim().split("\n").length, 1);
  assert.equal(child.stderr, "");
  assert.equal(JSON.parse(child.stdout).stage, "arguments");
});
