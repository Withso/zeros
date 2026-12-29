import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitingFile } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { transitionFile } from "../../../../../../scripts/internal-release/standalone.mjs";
import { interruptedExchange, prepareWindowsWorker, removeWindowsWorker, stageInstallationFile } from "../installation-exchange";
import { expect, it, vi } from "vitest";
import { beforeWindowsExchange, replaceOnWindows } from "../windows-exchange";

it("leaves both files in place if another window still uses Node after a minute", () => {
  const probe = vi.fn(() => { throw Object.assign(new Error("running"), { code: "EBUSY" }); });
  const pause = vi.fn();
  expect(() => beforeWindowsExchange(["node.exe"], undefined, probe, pause)).toThrow();
  expect(pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(60_000);
});

it("waits no longer in all if the trial left something running from the new Node as well", () => {
  const waited: string[] = [], pause = vi.fn();
  const probe = (file: string) => { waited.push(file); if (file === "new.tmp") throw Object.assign(new Error("running"), { code: "EBUSY" }); };
  expect(() => beforeWindowsExchange(["node.exe", "new.tmp"], 5_000, probe, pause)).toThrow("running");
  expect(waited.slice(0, 2)).toEqual(["node.exe", "new.tmp"]);
  expect(pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(5_000);
});

it("waits for a closing command and retries a held destination without removing it", () => {
  const held = () => { throw Object.assign(new Error("held"), { code: "EPERM" }); };
  const probe = vi.fn().mockImplementationOnce(held);
  beforeWindowsExchange(["node.exe"], undefined, probe, vi.fn());
  expect(probe).toHaveBeenCalledTimes(2);
  const replace = vi.fn().mockImplementationOnce(held);
  replaceOnWindows("ready", "node.exe", replace, vi.fn());
  expect(replace.mock.calls).toEqual([["ready", "node.exe"], ["ready", "node.exe"]]);
  const pause = vi.fn();
  expect(() => replaceOnWindows("ready", "node.exe", held, pause)).toThrow();
  expect(pause.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBe(30_000);
});

it("reads the target and original pair back from the command file", () => {
  const before = { node: "a".repeat(64), program: "b".repeat(64) };
  const after = { node: "c".repeat(64), program: "d".repeat(64) };
  expect(interruptedExchange(transitionFile("win32", before, after, 23))).toEqual({ target: 23, before, after });
  expect(interruptedExchange(transitionFile("win32", before, after))).toBeNull();
});

it("runs from verified copies that survive the renames, then removes them after the last step", () => {
  const root = mkdtempSync(join(tmpdir(), "win-exchange-"));
  try {
    const files = ["node.exe", "manager.cjs"].map(name => ({
      name, bytes: name.length, digest: createHash("sha256").update(name).digest("hex"),
    }));
    const slot = (name: string) => join(root, waitingFile(name));
    for (const file of files) stageInstallationFile(root, file.name, Buffer.from(file.name));
    stageInstallationFile(root, "zeros.cmd", Buffer.from("final"));
    expect(() => prepareWindowsWorker(root, files, 1)).toThrow(/space/);
    const worker = prepareWindowsWorker(root, files);
    expect(worker).toEqual([slot("worker-node"), slot("worker-program")]);
    renameSync(slot("node.exe"), join(root, "node.exe"));
    renameSync(slot("manager.cjs"), join(root, "zeros.cjs"));
    removeWindowsWorker(root);
    expect(worker.map(file => readFileSync(file, "utf8"))).toEqual(["node.exe", "manager.cjs"]);
    writeFileSync(worker[0], "stale");
    expect(prepareWindowsWorker(root, files)).toEqual(worker);
    expect(readFileSync(worker[0], "utf8")).toBe("node.exe");
    writeFileSync(worker[1], "damaged");
    writeFileSync(join(root, "zeros.cjs"), "damaged");
    expect(() => prepareWindowsWorker(root, files)).toThrow();
    renameSync(slot("zeros.cmd"), join(root, "zeros.cmd"));
    removeWindowsWorker(root);
    for (const file of worker) expect(() => readFileSync(file)).toThrow(/ENOENT/);
  } finally { rmSync(root, { force: true, recursive: true }); }
});
