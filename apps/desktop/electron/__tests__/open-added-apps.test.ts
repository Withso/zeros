import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chooseOpenApp, detectOpenApps, openInApp, removeOpenApp, undoRemoveOpenApp } from "../ipc/commands/open-apps";
import { setCloudItemFolderResolver } from "../ipc/commands/shell";

const mac = vi.hoisted(() => ({
  bundles: new Map<string, string>(), registered: new Map<string, string>(), missingFolders: new Set<string>(),
  cli: "", slowArtwork: false, spotlight: "", slowStarted: vi.fn(), stalled: "", unreadable: "", folderQueries: 0, picker: vi.fn(), exit: 0 as number | null,
}));
vi.mock("electron", () => ({ shell: {}, dialog: { showOpenDialog: mac.picker } }));
vi.mock("node:fs", async original => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, existsSync: (p: string) => mac.bundles.has(p) || fs.existsSync(p) };
});
vi.mock("node:fs/promises", async original => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    mkdtemp: async () => "/tmp/mock-icon",
    rm: async () => {},
    readFile: async () => Buffer.from("icon"),
    stat: async (p: string) => ({ isFile: () => p === mac.cli }),
    access: async (p: string) => {
      if (mac.slowArtwork && p.endsWith(".icns")) return;
      if (mac.slowArtwork && p === "/Applications/Rider.app") await new Promise(resolve => setTimeout(resolve, 2000));
      if (p === mac.stalled) { mac.slowStarted(); return new Promise(() => {}); }
      if (mac.missingFolders.has(p) || (p.endsWith(".app") && !mac.bundles.has(p))) {
        throw Object.assign(Error("missing"), { code: "ENOENT" });
      }
    },
  };
});
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: vi.fn((cmd: string, args: string[], _: unknown, done: (err: Error | null, out: string) => void) => {
    const last = args.at(-1)!;
    const path = last.replace(/\/Contents\/Info.plist$/, "");
    if (cmd === "mdfind") {
      if (mac.stalled && last.includes(mac.stalled)) return;
      return queueMicrotask(() => done(null, mac.spotlight));
    }
    if (mac.slowArtwork && args.includes("CFBundleIconFile")) {
      return setTimeout(() => done(null, "AppIcon"), 1000);
    }
    if (cmd.endsWith("sips")) return queueMicrotask(() => done(null, ""));
    if (path.startsWith("/Volumes/slow")) { mac.slowStarted(); return; }
    if (cmd.endsWith("osascript") && args.some(arg => arg.includes("NSBundle"))) {
      mac.folderQueries++;
      const parents = args.slice(4, -1);
      const match = [...mac.bundles].find(([location, id]) => parents.includes(dirname(location)) && id === last);
      if (!match && parents.some(parent => mac.missingFolders.has(parent) || parent === mac.unreadable)) {
        return queueMicrotask(() => done(Error("Incomplete folder lookup"), ""));
      }
      return queueMicrotask(() => done(null, match?.[0] ?? ""));
    }
    const id = path === mac.unreadable ? undefined : mac.bundles.get(path);
    const value = cmd.endsWith("osascript") ? mac.registered.get(last)
      : args.includes("json") && id ? JSON.stringify({ CFBundleIdentifier: id, CFBundlePackageType: id === "org.example.Library" ? "BNDL" : "APPL", CFBundleExecutable: "app" })
      : args.includes("CFBundleIdentifier") ? id : undefined;
    queueMicrotask(() => done(value || cmd.endsWith("osascript") ? null : Error("missing"), value ?? ""));
  }),
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(), unref: vi.fn() });
    queueMicrotask(() => child.emit("spawn"));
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
  mac.missingFolders.clear();
  mac.cli = "";
  mac.stalled = "";
  mac.slowArtwork = false;
  mac.spotlight = "";
  mac.unreadable = "";
  mac.folderQueries = 0;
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
  expect(saved()[0]).toMatchObject({ path: copy, foundPath: "/Moved/New.app" });
});

it("checks a removed app again after an inconclusive lookup", async () => {
  const { app } = await pick();
  mac.bundles.delete(path);
  mac.registered.set(bundle, path);
  mac.stalled = bundle;
  vi.useFakeTimers();
  const lookup = list();
  await vi.advanceTimersByTimeAsync(2500);
  expect(await lookup).toContainEqual({ id: app.id, uncertain: true });

  mac.stalled = "";
  expect((await list()).find(row => row.id === app.id)).toBeUndefined();
  await expect(launch(app.id)).rejects.toMatchObject({ code: "appGone" });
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

it("refuses a different bundle at a known app's chosen path", async () => {
  const location = "/Applications/Rider.app";
  await pick(location, "com.jetbrains.rider");
  await list();
  mac.bundles.set(location, "com.example.Other");
  await expect(launch("rider")).rejects.toMatchObject({ code: "appGone" });
  expect(spawn).not.toHaveBeenCalled();
  expect((await list()).some(row => row.id === "rider")).toBe(false);
});

it("uses the automatic installation only while the chosen edition is missing", async () => {
  const automatic = "/Applications/Rider.app";
  mac.bundles.set(automatic, "com.jetbrains.rider.eap");
  const { app } = await pick(path, "com.jetbrains.rider");
  mac.bundles.delete(path);
  expect((await list()).filter(row => row.id === app.id)).toEqual([expect.objectContaining({ name: "Rider" })]);
  await launch(app.id);
  expect(spawn).toHaveBeenLastCalledWith("open", ["-a", automatic, root], expect.anything());
  expect(saved()[0]).toMatchObject({ path, bundleId: "com.jetbrains.rider" });
  mac.bundles.set(path, "com.jetbrains.rider");
  await launch(app.id);
  expect(spawn).toHaveBeenLastCalledWith("open", ["-a", path, root], expect.anything());
});

it("falls back to the built-in CLI when the chosen desktop app is gone", async () => {
  const { app } = await pick(path, "ai.opencode.desktop");
  mac.bundles.delete(path);
  mac.cli = "/opt/homebrew/bin/opencode";
  await launch(app.id);
  expect(spawn).toHaveBeenCalledWith("osascript", ["-e", expect.stringContaining(mac.cli)], expect.anything());
  expect(await list()).toContainEqual(expect.objectContaining({ id: app.id, kind: "cli" }));
});

it("never switches copies on an inconclusive lookup", async () => {
  const { app } = await pick(path, "com.jetbrains.rider");
  mac.unreadable = path;
  mac.bundles.set("/Applications/Rider.app", "com.jetbrains.rider.eap");
  await expect(launch(app.id)).rejects.toMatchObject({ code: "openFailed" });
  expect(spawn).not.toHaveBeenCalled();
  expect(await list()).toContainEqual({ id: app.id, uncertain: true });
});

it("prefers the chosen copy after its drive comes back", async () => {
  const selected = "/Volumes/Disk/Editor.app";
  const { app } = await pick(selected);
  mac.bundles.delete(selected);
  mac.bundles.set(path, bundle);
  mac.registered.set(bundle, path);
  await list();
  mac.registered.clear();
  await launch(app.id);
  expect(spawn).toHaveBeenLastCalledWith("open", ["-a", path, root], expect.anything());
  mac.bundles.set(selected, bundle);
  await list();
  await launch(app.id);
  expect(spawn).toHaveBeenLastCalledWith("open", ["-a", selected, root], expect.anything());
});

it("finds the renamed app after eight neighbors with one folder query", async () => {
  const old = join(root, "Old.app");
  const { app } = await pick(old);
  mac.bundles.delete(old);
  for (let i = 0; i < 20; i++) {
    const other = join(root, "A" + i + ".app");
    mkdirSync(other);
    mac.bundles.set(other, "org.example.other" + i);
  }
  const renamed = join(root, "ZedFixture.app");
  mkdirSync(renamed);
  mac.bundles.set(renamed, bundle);
  expect(await list()).toContainEqual(expect.objectContaining({ id: app.id, name: "ZedFixture" }));
  expect(mac.folderQueries).toBe(1);
});

it("never evicts an app just because its drive timed out", async () => {
  vi.useFakeTimers();
  for (let i = 0; i < 50; i++) await pick("/App" + i + ".app", "org.app." + i);
  const data = saved();
  data[0].path = "/Volumes/slow/Old.app";
  writeFileSync(file(), JSON.stringify({ version: 1, apps: data }));
  let signal!: () => void;
  const started = new Promise<void>(resolve => { signal = resolve; });
  mac.slowStarted.mockImplementationOnce(signal);
  const full = pick().catch(error => error);
  await started;
  await vi.advanceTimersByTimeAsync(3000);
  expect(await full).toMatchObject({ code: "appLimit" });
  expect(saved()[0].id).toBe(data[0].id);
});

it("retains a renamed app at capacity if its ID cannot be rechecked", async () => {
  for (let i = 0; i < 50; i++) await pick("/Apps/App" + i + ".app", "org.app." + i);
  mac.bundles.delete("/Apps/App0.app");
  mac.unreadable = "/Apps/Renamed.app";
  mac.bundles.set(mac.unreadable, "org.app.0");
  await expect(pick()).rejects.toMatchObject({ code: "appLimit" });
  expect(saved()[0].bundleId).toBe("org.app.0");
});

it("bounds a stalled built-in probe and returns the healthy rows", async () => {
  vi.useFakeTimers();
  mac.stalled = "/Applications/Rider.app";
  mac.bundles.set("/Applications/PhpStorm.app", "com.jetbrains.PhpStorm");
  const complete = vi.fn();
  const rows = list().then(complete);
  await vi.advanceTimersByTimeAsync(2600);
  expect(mac.slowStarted).toHaveBeenCalled();
  expect(complete).toHaveBeenCalledWith(expect.arrayContaining([expect.objectContaining({ id: "phpstorm" })]));
  await rows;
});

it("keeps oversized damaged data beside the next save", async () => {
  writeFileSync(file(), "x".repeat(600_000));
  await list();
  expect(readdirSync(root)).toHaveLength(1);
  expect((await pick()).unsaved).not.toBe(true);
  const backup = readdirSync(root).find(f => f.includes(".damaged-"))!;
  expect(readFileSync(join(root, backup))).toHaveLength(600_000);
  expect(saved()).toHaveLength(1);
});

it("accepts an unpicked app by its usual name but verifies Spotlight matches", async () => {
  const location = "/Applications/Rider.app";
  mac.bundles.set(location, "com.jetbrains.rider.eap");
  expect(await list()).toContainEqual(expect.objectContaining({ id: "rider" }));
  await launch("rider");
  expect(spawn).toHaveBeenCalledWith("open", ["-a", location, root], expect.anything());
  mac.bundles.delete(location);
  mac.spotlight = "/Another/Rider.app";
  mac.bundles.set(mac.spotlight, "com.example.Other");
  await expect(launch("rider")).rejects.toMatchObject({ code: "appGone" });
  expect(spawn).toHaveBeenCalledTimes(1);
});

it.each([true, false])("reports a launch lookup timeout as openFailed (picked=%s)", async picked => {
  const { app } = await pick();
  const data = saved();
  data[0].path = "/Volumes/slow/Old.app";
  writeFileSync(file(), JSON.stringify({ version: 1, apps: data }));
  mac.stalled = "/Applications/Rider.app";
  vi.useFakeTimers();
  const opening = expect(launch(picked ? app.id : "rider")).rejects.toMatchObject({ code: "openFailed" });
  await vi.advanceTimersByTimeAsync(2600);
  await opening;
  expect(spawn).not.toHaveBeenCalled();
});

it("allows time to read artwork even after a slow lookup", async () => {
  vi.useFakeTimers();
  mac.bundles.set("/Applications/Rider.app", "com.jetbrains.rider");
  mac.slowArtwork = true;
  const apps = list();
  await vi.advanceTimersByTimeAsync(5100);
  expect(await apps).toContainEqual(expect.objectContaining({ id: "rider", iconDataUrl: "data:image/png;base64,aWNvbg==" }));
});

it("searches both folders in one call when a moved app is renamed", async () => {
  const { app } = await pick();
  const moved = "/Other/Example.app";
  mac.bundles.delete(path);
  mac.bundles.set(moved, bundle);
  mac.registered.set(bundle, moved);
  await list();
  expect(saved()[0].foundPath).toBe(moved);
  mac.bundles.delete(moved);
  mac.bundles.set("/Other/Renamed.app", bundle);
  expect(await list()).toContainEqual(expect.objectContaining({ id: app.id, name: "Renamed" }));
  expect(mac.folderQueries).toBe(1);
  expect(saved()[0]).toMatchObject({ path, foundPath: "/Other/Renamed.app" });
});

it("marks both added and built-in apps as uncertain on a stalled lookup", async () => {
  await pick();
  const data = saved();
  data[0].path = "/Volumes/slow/Old.app";
  writeFileSync(file(), JSON.stringify({ version: 1, apps: data }));
  mac.stalled = "/Applications/Rider.app";
  vi.useFakeTimers();
  const rows = list();
  await vi.advanceTimersByTimeAsync(5100);
  expect(await rows).toContainEqual({ id: "rider", uncertain: true });
  expect(await rows).toContainEqual({ id: data[0].id, uncertain: true });
});

it("reuses the exact named installation when the picker finds an early-access ID", async () => {
  const location = "/Applications/Rider.app";
  const { app } = await pick(location, "com.jetbrains.rider.eap");
  expect(app).toMatchObject({ id: "rider", name: "Rider" });
  expect(readdirSync(root)).toEqual([]);
  expect((await list()).filter(row => row.name === "Rider")).toHaveLength(1);
  await launch(app.id);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", location, root], expect.anything());
  const other = await pick("/Elsewhere/Rider.app", "com.jetbrains.rider.eap");
  expect(other.app.id).toMatch(/^added:/);
});

it("verifies Spotlight hits through the 32nd result and stops there", async () => {
  const hits = Array.from({ length: 33 }, (_, index) => "/Other/App" + index + ".app");
  mac.spotlight = hits.join("\n");
  for (const hit of hits) mac.bundles.set(hit, "org.example.Unrelated");
  mac.bundles.set(hits[31], "com.jetbrains.rider");
  mac.bundles.set(hits[32], "com.jetbrains.rider");
  await launch("rider");
  expect(spawn).toHaveBeenCalledWith("open", ["-a", hits[31], root], expect.anything());
  mac.bundles.delete(hits[31]);
  await expect(launch("rider")).rejects.toMatchObject({ code: "openFailed" });
  expect(spawn).toHaveBeenCalledTimes(1);
});

it("drops an added app when its parent folder is deleted", async () => {
  const { app } = await pick();
  mac.bundles.delete(path);
  mac.missingFolders.add(dirname(path));
  expect((await list()).some(row => row.id === app.id)).toBe(false);
  await expect(launch(app.id)).rejects.toMatchObject({ code: "appGone" });
});

it("uses the usual copy when the chosen folder disappears on a mounted disk", async () => {
  const chosen = "/Volumes/Disk/Apps/Rider.app";
  const usual = "/Applications/Rider.app";
  const { app } = await pick(chosen, "com.jetbrains.rider");
  mac.bundles.delete(chosen);
  mac.missingFolders.add(dirname(chosen));
  mac.bundles.set(usual, "com.jetbrains.rider.eap");
  expect(await list()).toContainEqual(expect.objectContaining({ id: app.id, name: "Rider" }));
  await launch(app.id);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", usual, root], expect.anything());
});

it("keeps the lookup uncertain when the parent exists but cannot be read", async () => {
  const { app } = await pick();
  mac.bundles.delete(path);
  mac.unreadable = dirname(path);
  expect(await list()).toContainEqual({ id: app.id, uncertain: true });
  await expect(launch(app.id)).rejects.toMatchObject({ code: "openFailed" });
});

it("never evicts an app on an unmounted disk", async () => {
  const chosen = "/Volumes/Disk/Apps/Example.app";
  const { app } = await pick(chosen);
  mac.bundles.delete(chosen);
  mac.missingFolders.add(dirname(chosen));
  mac.missingFolders.add("/Volumes/Disk");
  expect(await list()).toContainEqual({ id: app.id, uncertain: true });
  await expect(launch(app.id)).rejects.toMatchObject({ code: "openFailed" });
  for (let i = 1; i < 50; i++) await pick("/App" + i + ".app", "org.app." + i);
  await expect(pick("/Extra.app", "org.example.extra")).rejects.toMatchObject({ code: "appLimit" });
  expect(saved()[0].id).toBe(app.id);
});

it("reuses the known row when picking the usual copy after the saved copy is gone", async () => {
  const { app } = await pick(path, "com.jetbrains.rider");
  mac.bundles.delete(path);
  const usual = "/Applications/Rider.app";
  const choice = await pick(usual, "com.jetbrains.rider.eap");
  expect(choice.app.id).toBe(app.id);
  expect(saved()).toHaveLength(1);
  expect(saved()[0].path).toBe(path);
  expect((await list()).filter(row => row.name === "Rider")).toHaveLength(1);
  await launch(choice.app.id);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", usual, root], expect.anything());
});
