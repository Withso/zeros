import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

const script = join(__dirname, "..", "check-internal-host-reboot.mjs");

function scratch() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "reboot-check-")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const pkg = join(dir, "pkg");
  mkdirSync(pkg);
  return { dir, pkg };
}
// HOME points into the scratch folder, so a refusal that failed could only delete scratch files.
const run = (dir: string, ...args: string[]) => spawnSync(process.execPath, [script, ...args],
  { encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir }, timeout: 60_000 });

// Never aimed at a real root folder: a broken refusal must not be able to delete anything outside the scratch folder.
it("cleans up only a folder prepare marked, never home or the package", () => {
  const { dir, pkg } = scratch();
  const state = join(dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "keep.txt"), "mine");
  const unmarked = run(dir, "cleanup", pkg, state);
  expect(unmarked.status).not.toBe(0);
  expect(unmarked.stderr).toMatch(/not a folder this check prepared/);
  expect(existsSync(join(state, "keep.txt"))).toBe(true);

  for (const target of [dir, pkg]) {
    writeFileSync(join(target, "reboot-check.json"), JSON.stringify({ kind: "zeros-host-reboot-check" }));
    const refused = run(dir, "cleanup", pkg, target);
    expect(refused.status, target).not.toBe(0);
    expect(refused.stderr).toMatch(/Refusing to clean up/);
  }
  expect(existsSync(join(pkg, "reboot-check.json"))).toBe(true);
  expect(existsSync(join(state, "keep.txt"))).toBe(true);
});

it("prepares only an empty or new folder", () => {
  const { dir, pkg } = scratch();
  const state = join(dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "keep.txt"), "mine");
  const refused = run(dir, "prepare", pkg, state);
  expect(refused.status).not.toBe(0);
  expect(refused.stderr).toMatch(/is not empty/);
  expect(existsSync(join(state, "reboot-check.json"))).toBe(false);
});

it("removes what prepare made and the folder once it is empty, keeping anything else", () => {
  const { dir, pkg } = scratch();
  const state = join(dir, "state");
  mkdirSync(state);
  writeFileSync(join(state, "reboot-check.json"), JSON.stringify({ kind: "zeros-host-reboot-check", preparedAt: new Date().toISOString(), relay: null }));
  const cleaned = run(dir, "cleanup", pkg, state);
  expect(cleaned.status, cleaned.stderr).toBe(0);
  expect(existsSync(state)).toBe(false);

  mkdirSync(state);
  writeFileSync(join(state, "reboot-check.json"), JSON.stringify({ kind: "zeros-host-reboot-check", preparedAt: new Date().toISOString(), relay: null }));
  writeFileSync(join(state, "keep.txt"), "mine");
  expect(run(dir, "cleanup", pkg, state).status).toBe(0);
  expect(existsSync(join(state, "keep.txt"))).toBe(true);
  expect(existsSync(join(state, "reboot-check.json"))).toBe(false);
});
