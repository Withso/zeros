import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

const script = join(__dirname, "..", "check-internal-host-service.mjs");

it.each(["removed", "disable failed", "key removal failed"] as const)(
  "cleans up a partially enabled service and keeps anything needed for recovery (%s)", outcome => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "host-service-test-")));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const record = join(dir, "record");
    writeFileSync(join(dir, "zeros.cjs"), `
      const fs = require("node:fs");
      const path = require("node:path");
      const profile = process.argv.at(-1);
      const action = process.argv.slice(3, 5).filter(a => a !== "--profile").join(" ");
      const config = path.join(profile, "service.json");
      const key = path.join(profile, "unlock-key");
      fs.appendFileSync(process.env.RECORD, JSON.stringify({ action, profile }) + "\\n");
      if (action === "init") {
        fs.mkdirSync(profile);
        fs.writeFileSync(key, "fixture");
        console.log("Stored the unlock key: test");
      } else if (action === "service enable") {
        fs.writeFileSync(config, "fixture");
        console.error("start failed");
        process.exitCode = 1;
      } else if (action === "service disable") {
        if (process.env.OUTCOME === "disable failed") process.exit(1);
        fs.unlinkSync(config);
      } else if (action === "unlock-key remove") {
        if (process.env.OUTCOME === "key removal failed") process.exit(1);
        fs.unlinkSync(key);
      } else process.exit(2);
    `);
    const result = spawnSync(process.execPath, [script, dir], {
      encoding: "utf8", timeout: 30_000,
      env: { ...process.env, TEMP: dir, TMP: dir, TMPDIR: dir, HOME: dir, USERPROFILE: dir, RECORD: record, OUTCOME: outcome },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("start failed");
    const calls = readFileSync(record, "utf8").trim().split("\n").map(line => JSON.parse(line) as { action: string; profile: string });
    expect(calls.map(call => call.action)).toEqual(["init", "service enable", "service disable", "unlock-key remove"]);
    const profile = calls[0]!.profile;
    expect(calls.every(call => call.profile === profile)).toBe(true);
    expect(existsSync(profile)).toBe(outcome !== "removed");
    expect(existsSync(join(profile, "service.json"))).toBe(outcome === "disable failed");
    expect(existsSync(join(profile, "unlock-key"))).toBe(outcome === "key removal failed");
    if (outcome !== "removed") expect(result.stderr).toContain(profile);
  });
