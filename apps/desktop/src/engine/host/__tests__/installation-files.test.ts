import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { addExchangeList, waitingFile } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { startExchanges } from "../exchange-schedule";
import { candidate, stageExchange, stageInstallationFile } from "../installation-exchange";

const hook = vi.hoisted(() => ({ beforeRead: undefined as ((file: unknown) => void) | undefined }));
vi.mock("node:fs", async load => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
    const run = hook.beforeRead;
    hook.beforeRead = undefined;
    run?.(args[0]);
    return fs.readFileSync(...args);
  } };
});

const contents = "next program";
const file = { name: "manager.cjs", bytes: contents.length, digest: createHash("sha256").update(contents).digest("hex") };

function folder() {
  const home = mkdtempSync(join(tmpdir(), "installation-files-")), root = join(home, "install");
  onTestFinished(() => { hook.beforeRead = undefined; rmSync(home, { recursive: true, force: true }); });
  mkdirSync(root);
  const other = join(home, "other"), waiting = join(root, waitingFile(file.name)), installed = join(root, "zeros.cjs");
  writeFileSync(other, contents);
  return { root, other, waiting, installed };
}

it("takes the waiting file first, then the installed one, and only with the signed contents", () => {
  const { root, waiting, installed } = folder();
  expect(() => candidate(root, file)).toThrow();
  writeFileSync(installed, contents);
  expect(candidate(root, file)).toBe(installed);
  writeFileSync(waiting, contents);
  expect(candidate(root, file)).toBe(waiting);
  for (const wrong of ["next Program", contents + " ", ""]) {
    writeFileSync(waiting, wrong);
    expect(() => candidate(root, file)).toThrow();
  }
});

it("refuses a second name and a folder, also with the signed contents behind it", () => {
  for (const place of ["waiting", "installed"] as const) {
    const at = folder();
    linkSync(at.other, at[place]);
    expect(() => candidate(at.root, file)).toThrow();
    rmSync(at[place]);
    mkdirSync(at[place]);
    expect(() => candidate(at.root, file)).toThrow();
  }
});

// Making a link needs a right of its own on Windows.
const links = it.skipIf(process.platform === "win32");

links("refuses a link, also with the signed contents behind it", () => {
  for (const place of ["waiting", "installed"] as const) {
    const at = folder();
    symlinkSync(at.other, at[place]);
    expect(() => candidate(at.root, file)).toThrow();
  }
  const { root, waiting, installed } = folder();
  writeFileSync(installed, contents);
  symlinkSync("nowhere", waiting);
  expect(() => candidate(root, file)).toThrow();
});

links("refuses a file that becomes a link between its check and its reading", () => {
  const { root, other, waiting } = folder();
  writeFileSync(waiting, contents);
  hook.beforeRead = () => { rmSync(waiting); symlinkSync(other, waiting); };
  expect(() => candidate(root, file)).toThrow();
  expect(hook.beforeRead).toBeUndefined();
});

it("refuses a file that is exchanged between its check and its reading", () => {
  const { root, other, waiting } = folder();
  writeFileSync(waiting, contents);
  // Windows lets nobody rename over a file that is open. Then nothing was exchanged, and the file is still the checked one.
  let exchanged = true;
  hook.beforeRead = () => { try { renameSync(other, waiting); } catch { exchanged = false; } };
  if (process.platform !== "win32") expect(() => candidate(root, file)).toThrow();
  else { try { candidate(root, file); expect(exchanged).toBe(false); } catch { expect(exchanged).toBe(true); } }
});

links("stages over a link without touching what it leads to", () => {
  const { root, other, waiting } = folder();
  symlinkSync(other, waiting);
  stageInstallationFile(root, file.name, Buffer.from("staged"));
  expect(readFileSync(other, "utf8")).toBe(contents);
  expect(readFileSync(waiting, "utf8")).toBe("staged");
  expect(statSync(waiting).mode & 0o777).toBe(0o700);
});

it("stages over a second name without touching the other one, and where nothing waits", () => {
  const { root, other, waiting } = folder();
  linkSync(other, waiting);
  for (const next of ["staged", "again"]) {
    stageInstallationFile(root, file.name, Buffer.from(next));
    expect(readFileSync(waiting, "utf8")).toBe(next);
  }
  expect(readFileSync(other, "utf8")).toBe(contents);
  rmSync(waiting);
  stageInstallationFile(root, file.name, Buffer.from("new"));
  expect(readFileSync(waiting, "utf8")).toBe("new");
});

links("counts no file as installed that is exchanged between its check and its reading", async () => {
  const { root, other, installed } = folder(), load = vi.fn();
  writeFileSync(installed, contents);
  hook.beforeRead = () => { rmSync(installed); symlinkSync(other, installed); };
  await expect(stageExchange(root, [file], Buffer.from("release"), load, 100_000_000)).rejects.toThrow();
  expect(load).not.toHaveBeenCalled();
});

links("downloads again instead of reusing a waiting link", async () => {
  const { root, other, waiting, installed } = folder(), load = vi.fn(async () => { throw new Error("offline"); });
  writeFileSync(installed, "old program!");
  symlinkSync(other, waiting);
  await expect(stageExchange(root, [file], Buffer.from("release"), load, 100_000_000)).rejects.toThrow("offline");
  expect(existsSync(waiting)).toBe(false);
  expect(readFileSync(other, "utf8")).toBe(contents);
});

it.runIf(process.platform === "linux")("starts the services again only with the program that was checked", async () => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const { root } = folder(), dir = join(root, "build-1"), launch = vi.fn();
  mkdirSync(dir);
  for (const name of ["zeros.cjs", "node", "manager.cjs", "NODE-LICENSE", "zeros", "release.json"]) {
    writeFileSync(join(dir, name), name);
    if (name !== "manager.cjs") writeFileSync(join(root, name), name);
  }
  addExchangeList(dir, process.platform, true);
  const program = join(root, waitingFile("manager.cjs")), copy = join(root, waitingFile("restart-program"));
  // The first read by its name comes after the check.
  const swap = (file: unknown) => { if (file === program) writeFileSync(program, "another one"); else hook.beforeRead = swap; };
  hook.beforeRead = swap;
  const said = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => { said.mockRestore(); });
  const stop = startExchanges({ installation: { root, version: 1 }, idle: () => true, quiet: async () => true, managed: () => true },
    async () => async name => Buffer.from(name), launch);
  await vi.advanceTimersByTimeAsync(60_000);
  stop?.();
  expect(readFileSync(program, "utf8")).toBe("another one");
  expect(existsSync(copy) && readFileSync(copy, "utf8") === "another one").toBe(false);
  expect(launch).not.toHaveBeenCalled();
});
