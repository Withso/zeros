import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { APP_ENGINE_USAGE, appEngineCli } from "../app-engine";
import { posixOnly } from "./profile-fixtures";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for the app's bundled engine: one profile, one owner. */
function setup(start = `echo $$ > "$S/pid"; while [ -f "$S/pid" ]; do sleep 0.05; done; echo late || touch "$S/broken-pipe"`) {
  const home = mkdtempSync(join(tmpdir(), "app-engine-"));
  dirs.push(home);
  const app = join(home, "Applications", "Zeros Dev.app");
  const file = join(app, "Contents", "Resources", "zeros-engine");
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, `#!/bin/sh
S="${home}"
[ "$1" = engine ] || exit 9
env | grep '^ZEROS_' > "$S/env"
echo "$2" >> "$S/calls"
case "$2" in
  status) if [ -f "$S/pid" ]; then echo "Engine running • PID $(cat "$S/pid")"; else echo "Engine stopped"; fi;;
  stop) rm -f "$S/pid"; echo "Engine stopped";;
  start) ${start};;
esac
`);
  chmodSync(file, 0o755);
  const out: string[] = [], err: string[] = [];
  const run = (...args: string[]) => appEngineCli(args, { home, platform: "darwin", readyMs: 5000, out: line => out.push(line), err: line => err.push(line) });
  const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n");
  return { home, app, out, err, run, calls };
}

posixOnly("starts, reports and stops the app's own engine, once", async () => {
  vi.stubEnv("ZEROS_DATA_DIR", "/elsewhere");
  vi.stubEnv("ZEROS_CHANNEL", "alpha");
  const { home, out, run, calls } = setup();
  expect(await run("status")).toBe(0);
  expect(await run("start")).toBe(0);
  expect(await run("start")).toBe(0);
  expect(out).toEqual(["Engine stopped", expect.stringContaining("Engine running"), expect.stringContaining("Engine running")]);
  expect(calls().filter(call => call === "start")).toHaveLength(1);
  // The app's build decides its profile, whatever this shell has set.
  expect(readFileSync(join(home, "env"), "utf8")).toBe("");
  expect(await run("stop")).toBe(0);
  expect(await run("status")).toBe(0);
  expect(out.at(-1)).toBe("Engine stopped");
  await new Promise(resolve => setTimeout(resolve, 200));
  expect(existsSync(join(home, "broken-pipe"))).toBe(false);
});

posixOnly("says when the engine could not start", async () => {
  const { err, run } = setup("exit 1");
  expect(await run("start")).toBe(1);
  expect(err).toEqual([expect.stringContaining("did not start")]);
});

it("never makes an engine where there is no app", async () => {
  const { home, err, run } = setup();
  rmSync(join(home, "Applications"), { recursive: true });
  expect(await run("start", "--app", join(home, "Zeros Dev.app"))).toBe(1);
  expect(err[0]).toContain("No Zeros app was found");
  expect(await appEngineCli(["status"], { platform: "linux", err: line => err.push(line) })).toBe(1);
  expect(err[1]).toContain("zeros host");
  for (const args of [[], ["restart"], ["status", "--app"], ["status", "--app", "relative"], ["status", "extra"]]) expect(await run(...args)).toBe(2);
  expect(err.at(-1)).toBe(APP_ENGINE_USAGE);
});
