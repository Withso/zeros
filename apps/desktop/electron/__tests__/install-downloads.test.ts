import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mac = vi.hoisted(() => ({ root: "", quits: [] as (() => void)[], left: [] as ((left: unknown) => void)[] }));
vi.mock("electron", () => ({
  app: { getPath: (name: string) => `${mac.root}/${name}`, once: (_event: string, quit: () => void) => mac.quits.push(quit) },
  dialog: {}, safeStorage: {}, webFrameMain: {},
}));
vi.mock("../browser-preview-window", () => ({ previewWindowOf: () => null }));
vi.mock("../ipc/commands/auth-session", () => ({ onMainAccountsLeft: (listener: (left: unknown) => void) => mac.left.push(listener) }));
vi.mock("../ipc/events", () => ({ emitEvent: () => undefined, getMainWindow: () => null }));
vi.mock("../ipc/iframe-picker", () => ({ browserTabFrameName: () => null }));
vi.mock("../remote-hosts/controller-identity", () => ({
  safeStorageSealing: () => ({
    available: async () => true,
    seal: async (text: string) => Buffer.from(text),
    unseal: async (sealed: Buffer) => ({ plainText: sealed.toString(), shouldReEncrypt: false }),
  }),
}));
import { installBrowserDownloads } from "../browser/install-downloads";

let installed: ReturnType<typeof installBrowserDownloads>;
beforeEach(() => {
  mac.root = mkdtempSync(join(tmpdir(), "zeros-install-downloads-"));
  mkdirSync(join(mac.root, "userData"));
  mac.quits = [];
  mac.left = [];
  installed = installBrowserDownloads({ artifactRoot: join(mac.root, "artifacts"), isAppUrl: () => false });
});
afterEach(() => {
  installed.downloads.dispose();
  rmSync(mac.root, { recursive: true, force: true });
});

it("starts afresh with each other choice, and ends the open questions only when downloads are turned off", async () => {
  const { setting, downloads } = installed;
  const startAfresh = vi.spyOn(downloads, "startAfresh"), refuseAll = vi.spyOn(downloads, "refuseAll");
  const calls = () => [startAfresh.mock.calls.length, refuseAll.mock.calls.length];
  await setting.setPermission("always");
  expect(calls()).toEqual([1, 0]);
  await setting.setPermission("always");
  expect(calls()).toEqual([1, 0]);
  await setting.setPermission("never");
  expect(calls()).toEqual([2, 1]);
});

it("ends the downloads of an account that leaves, and all of them with the app", () => {
  const { tabs, downloads } = installed;
  const signOut = vi.spyOn(tabs, "signOut"), dispose = vi.spyOn(downloads, "dispose");
  for (const left of [{ signedOut: "account-1" }, { held: ["account-2"] }]) for (const listener of mac.left) listener(left);
  expect(signOut.mock.calls).toEqual([[{ signedOut: "account-1" }], [{ held: ["account-2"] }]]);
  for (const quit of mac.quits) quit();
  expect(dispose).toHaveBeenCalledOnce();
});
