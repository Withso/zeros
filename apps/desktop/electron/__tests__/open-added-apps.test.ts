import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chooseOpenApp, detectOpenApps, openInApp, removeOpenApp, undoRemoveOpenApp } from "../ipc/commands/open-apps";
import { setCloudItemFolderResolver } from "../ipc/commands/shell";

const mac = vi.hoisted(() => ({
  bundles: new Map<string, string>(), registered: new Map<string, string>(),
  picker: vi.fn(), exit: 0 as number | null,
}));
vi.mock("electron", () => ({ shell: {}, dialog: { showOpenDialog: mac.picker } }));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: vi.fn((cmd: string, args: string[], _: unknown, done: (err: Error | null, out: string) => void) => {
    const last = args.at(-1)!;
    const path = last.replace(/\/Contents\/Info.plist$/, "");
    if (path.startsWith("/Volumes/slow")) return;
    const id = mac.bundles.get(path);
    const value = cmd.endsWith("osascript") ? mac.registered.get(last)
      : args.includes("json") && id ? JSON.stringify({ CFBundleIdentifier: id, CFBundlePackageType: id === "org.example.Library" ? "BNDL" : "APPL", CFBundleExecutable: "app" })
      : args.includes("CFBundleIdentifier") ? id : undefined;
    queueMicrotask(() => done(value ? null : Error("missing"), value ?? ""));
  }),
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    if (mac.exit !== null) queueMicrotask(() => child.emit("close", mac.exit));
    return child;
  }),
}));

let root: string;
const event = { sender: { id: 7 } } as never;
const file = () => join(root, "open-apps.json");
const saved = () => JSON.parse(readFileSync(file(), "utf8")).apps;
const original = Object.getOwnPropertyDescriptor(process, "platform")!;
const path = "/Apps/Example.app";
const bundle = "org.example.Editor";
const choose = () => chooseOpenApp({}, event) as Promise<{ app: { id: string; name: string }; unsaved?: boolean }>;
async function pick(location = path, id = bundle) {
  mac.bundles.set(location, id);
  mac.picker.mockResolvedValue({ filePaths: [location], canceled: false });
  return choose();
}
const list = async () => (await detectOpenApps({}, event)) as { id: string; name: string; added?: boolean }[];
const launch = (appId: string, args = {}) => openInApp({ path: root, appId, ...args }, event);
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "open-apps-")));
  vi.stubEnv("ZEROS_DATA_DIR", root);
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.clearAllMocks();
  mac.bundles.clear();
  mac.registered.clear();
  mac.exit = 0;
});
afterEach(() => {
  Object.defineProperty(process, "platform", original);
  setCloudItemFolderResolver(undefined);
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("serializes pickers across windows and cancels silently", async () => {
  let finish!: (result: unknown) => void;
  mac.picker.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = choose();
  expect(await chooseOpenApp({}, { sender: { id: 8 } } as never)).toBeNull();
  finish({ canceled: true, filePaths: [] });
  expect(await first).toBeNull();
  expect(mac.picker).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ defaultPath: "/Applications", buttonLabel: "Add" }));
  expect(readdirSync(root)).toEqual([]);
});
it("never picks outside macOS", async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  await expect(choose()).rejects.toThrow();
  expect(mac.picker).not.toHaveBeenCalled();
});
it.each([["/bad.txt", bundle, "invalidApp"], [path, "", "invalidApp"], [path, "com.zeros", "ownApp"], [path, "com.zeros.alpha", "ownApp"]])(
  "rejects %s %s", async (location, id, code) => {
    await expect(pick(location, id)).rejects.toMatchObject({ code });
    expect(readdirSync(root)).toEqual([]);
  },
);
it.each([["com.apple.finder", "finder"], ["com.apple.Terminal", "terminal"], ["com.microsoft.VSCode", "vscode"], ["ai.opencode.desktop", "opencode"],
  ["com.jetbrains.rider", "rider"], ["com.jetbrains.PhpStorm", "phpstorm"], ["com.jetbrains.datagrip", "datagrip"], ["com.vscodium", "vscodium"]])(
  "selects the existing %s row without making it removable", async (id, expected) => {
    const { app } = await pick(path, id);
    expect(app.id).toBe(expected);
    expect((await list()).filter(row => row.id === expected)).toHaveLength(1);
    await expect(removeOpenApp({ appId: expected }, event)).rejects.toThrow();
  },
);
it("uses the selected copy and updates its name after a move, deletion and reinstall", async () => {
  const first = await pick();
  const copy = "/Second/Example.app";
  const { app } = await pick(copy);
  expect(app.id).toBe(first.app.id);
  expect(JSON.stringify(app)).not.toContain("/Second");
  expect(app).toMatchObject({ added: true, iconDataUrl: null });
  expect(saved()).toHaveLength(1);
  mac.registered.set(bundle, path);
  await launch(app.id);
  expect(spawn).toHaveBeenLastCalledWith("open", ["-a", copy, root], expect.anything());
  mac.bundles.set(copy, "org.unrelated.app");
  await launch(app.id);
  expect(spawn).toHaveBeenLastCalledWith("open", ["-a", path, root], expect.anything());
  mac.bundles.delete(path);
  await expect(launch(app.id)).rejects.toMatchObject({ code: "appGone" });
  expect((await list()).some(row => row.added)).toBe(false);
  expect(saved()).toHaveLength(1);
  mac.registered.set(bundle, "/Moved/New.app");
  mac.bundles.set("/Moved/New.app", bundle);
  expect(await list()).toContainEqual(expect.objectContaining({ name: "New", id: app.id }));
  expect(saved()[0].path).toBe("/Moved/New.app");
});
it("bounds an unavailable volume and discards the oldest missing app at capacity", async () => {
  vi.useFakeTimers();
  for (let i = 0; i < 50; i++) await pick("/App" + i + ".app", "org.app." + i);
  await expect(pick()).rejects.toMatchObject({ code: "appLimit" });
  mac.bundles.delete("/App1.app");
  mac.bundles.delete("/App3.app");
  await pick();
  expect(saved().map((row: { name: string }) => row.name).slice(0, 3)).toEqual(["App0", "App2", "App3"]);
  const data = saved();
  data[0].path = "/Volumes/slow/App0.app";
  writeFileSync(file(), JSON.stringify({ version: 1, apps: data }));
  const rows = list();
  await vi.advanceTimersByTimeAsync(6000);
  expect((await rows).map(row => row.name)).not.toContain("App0");
});
it("keeps damaged data only at the first write", async () => {
  writeFileSync(file(), "{");
  expect((await list())[0].id).toBe("finder");
  expect(readdirSync(root)).toHaveLength(1);
  await pick();
  const backup = readdirSync(root).find(f => f.includes(".damaged-"))!;
  expect(readFileSync(join(root, backup), "utf8")).toBe("{");
  expect(saved()).toHaveLength(1);
});
it("protects newer data and permits one launch on save failure", async () => {
  const text = '{"version":2,"apps":[]}';
  writeFileSync(file(), text);
  const result = await pick();
  expect(result.unsaved).toBe(true);
  await launch(result.app.id);
  await expect(launch(result.app.id)).rejects.toThrow();
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(readFileSync(file(), "utf8")).toBe(text);
});
it("removes and restores by token in original order even for identical names", async () => {
  const { app } = await pick();
  const second = await pick("/Another/Example.app", "org.example.Other");
  const token = await removeOpenApp({ appId: app.id }, event);
  await expect(launch(app.id)).rejects.toThrow();
  await undoRemoveOpenApp({ token }, event);
  expect((await list()).filter(a => a.added).map(a => a.id)).toEqual([app.id, second.app.id]);
  await expect(undoRemoveOpenApp({ token }, event)).rejects.toThrow();
});
it("never launches a renderer-supplied application, binary, arguments or unknown ID", async () => {
  const { app } = await pick();
  for (const id of [path, bundle, "unknown", "__proto__"]) await expect(launch(id)).rejects.toThrow();
  for (const key of ["appPath", "binary", "args"]) await expect(launch(app.id, { [key]: path })).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
});
it("keeps the app if a folder or file disappears and passes exact local and synced files", async () => {
  const { app } = await pick();
  await expect(launch(app.id, { path: join(root, "gone") })).rejects.toMatchObject({ code: "targetGone" });
  const item = { path: "notes.txt", item: true, root: { kind: "local", folder: root } };
  await expect(launch(app.id, item)).rejects.toMatchObject({ code: "targetGone" });
  writeFileSync(join(root, item.path), "");
  setCloudItemFolderResolver(() => root);
  for (const source of [item.root, { kind: "cloud", workspaceId: "fixture" }]) {
    await launch(app.id, { ...item, root: source });
    expect(spawn).toHaveBeenLastCalledWith("open", ["-a", path, join(root, item.path)], expect.anything());
  }
  expect(saved()).toHaveLength(1);
});
it("reports refusal once and stops waiting after 30 seconds", async () => {
  const { app } = await pick();
  mac.exit = 1;
  await expect(launch(app.id)).rejects.toMatchObject({ code: "openFailed" });
  vi.useFakeTimers();
  mac.exit = null;
  const slow = expect(launch(app.id)).rejects.toMatchObject({ code: "openTimeout" });
  await vi.advanceTimersByTimeAsync(30_000);
  await slow;
  expect(spawn).toHaveBeenCalledTimes(2);
});

it("recognizes a non-app bundle even when its name ends in .app", async () => {
  await expect(pick(path, "org.example.Library")).rejects.toMatchObject({ code: "invalidApp" });
  expect(readdirSync(root)).toEqual([]);
});
it("does not follow unverified app IDs supplied by damaged storage", async () => {
  mac.bundles.set(path, bundle);
  writeFileSync(file(), JSON.stringify({ version: 1, apps: [{ id: "added:bad", path, bundleId: bundle, name: "Bad" }] }));
  await expect(launch("added:bad")).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
});
it("launches the chosen copy of a known editor, including after restarting detection", async () => {
  const { app } = await pick(path, "com.microsoft.VSCode");
  await list();
  await launch(app.id);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", path, root], expect.anything());
});

it("finds a renamed app by bundle ID before Launch Services has indexed it", async () => {
  const before = join(root, "Old.app");
  const after = join(root, "Renamed.app");
  const { app } = await pick(before);
  mac.bundles.delete(before);
  mac.registered.set(bundle, before);
  for (const candidate of [join(root, "Other.app"), after]) {
    mkdirSync(candidate);
    mac.bundles.set(candidate, candidate === after ? bundle : "org.example.Other");
  }
  expect(await list()).toContainEqual(expect.objectContaining({ id: app.id, name: "Renamed" }));
  await launch(app.id);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", after, root], expect.anything());
});
