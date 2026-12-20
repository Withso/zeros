import { chmodSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";

vi.mock("../windows-profile", async importOriginal => ({
  ...await importOriginal<typeof import("../windows-profile")>(), assertWindowsStorage: vi.fn(),
}));
const { assertWindowsStorage } = await import("../windows-profile");
const { checkMirrorFolder } = await import("../../../cli-cloud");
const { SERVICE_EXIT } = await import("../service-exit");

const CHANGED = "Cloud mirror folder changed. Choose a new folder.";
const refusal = new Error("Windows could not verify or provision private host storage.");

function mirrorFolder() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "cli-mirror-folder-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, "copy");
  mkdirSync(folder, { mode: 0o700 });
  const stat = lstatSync(folder, { bigint: true });
  const recorded = { dev: String(stat.dev), ino: String(stat.ino), birth: String(stat.birthtimeNs), persistent: null };
  const replace = () => {
    renameSync(folder, folder + "-moved");
    mkdirSync(folder, { mode: 0o700 });
  };
  return { folder, recorded, replace };
}
const check = (folder: string, recorded: ReturnType<typeof mirrorFolder>["recorded"], platform: NodeJS.Platform, contents = () => true) =>
  checkMirrorFolder(folder, lstatSync(folder, { bigint: true }), recorded, contents, CHANGED, platform);

beforeEach(() => { vi.mocked(assertWindowsStorage).mockReset(); });

it("names a replaced Windows mirror folder as changed, for the owner, before its access list is checked", () => {
  const { folder, recorded, replace } = mirrorFolder();
  // A folder made in its place, as by mkdir, has no private access list either.
  vi.mocked(assertWindowsStorage).mockImplementation(() => { throw refusal; });
  replace();
  expect(() => check(folder, recorded, "win32")).toThrow(expect.objectContaining({ message: CHANGED, exit: SERVICE_EXIT.needsAttention }));
  expect(assertWindowsStorage).not.toHaveBeenCalled();
});

it("checks the recorded Windows folder's access list before its contents, and keeps a failed check retried", () => {
  const { folder, recorded } = mirrorFolder();
  const contents = vi.fn(() => true);
  check(folder, recorded, "win32", contents);
  expect(assertWindowsStorage).toHaveBeenCalledWith(folder, []);
  expect(contents).toHaveBeenCalledTimes(1);
  // The check can't say whether the list is loose or PowerShell failed, so it stays a plain failure.
  vi.mocked(assertWindowsStorage).mockImplementation(() => { throw refusal; });
  contents.mockClear();
  let thrown: unknown;
  try { check(folder, recorded, "win32", contents); } catch (error) { thrown = error; }
  expect(thrown).toMatchObject({ message: refusal.message });
  expect((thrown as { exit?: number }).exit ?? SERVICE_EXIT.failed).toBe(SERVICE_EXIT.failed);
  expect(contents).not.toHaveBeenCalled();
  expect(() => check(folder, recorded, "win32", () => false)).toThrow(refusal.message);
});

it.skipIf(process.platform === "win32")("keeps the POSIX order: a loosened mode first, then the folder, then its contents", () => {
  const { folder, recorded, replace } = mirrorFolder();
  expect(() => check(folder, recorded, "linux")).not.toThrow();
  expect(() => check(folder, recorded, "linux", () => false)).toThrow(expect.objectContaining({ message: CHANGED, exit: SERVICE_EXIT.needsAttention }));
  chmodSync(folder, 0o750);
  expect(() => check(folder, recorded, "linux", () => false))
    .toThrow(expect.objectContaining({ message: "Mirror folder must be private.", exit: SERVICE_EXIT.needsAttention }));
  replace();
  expect(() => check(folder, recorded, "linux")).toThrow(expect.objectContaining({ message: CHANGED, exit: SERVICE_EXIT.needsAttention }));
  expect(assertWindowsStorage).not.toHaveBeenCalled();
});
