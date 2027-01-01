import { EventEmitter } from "node:events";
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { detectOpenApps, openInApp } from "../ipc/commands/open-apps";

vi.mock("electron", () => ({ shell: { showItemInFolder: vi.fn() } }));

const installed = vi.hoisted(() => ({
  apps: new Set<string>(),
  xed: true,
  xedFails: false,
  onXed: vi.fn(),
}));
const XCODE = "/Applications/Xcode.app";
const XED = `${XCODE}/Contents/Developer/usr/bin/xed`;

const bundles = new Map([
  ["Windsurf.app", "com.exafunction.windsurf"],
  ["Sublime Text.app", "com.sublimetext.4"],
  ["WebStorm.app", "com.jetbrains.WebStorm"],
  ["iTerm.app", "com.googlecode.iterm2"],
  ["Ghostty.app", "com.mitchellh.ghostty"],
  ["Fork.app", "com.DanPristupov.Fork"],
  ["Warp.app", "dev.warp.Warp-Stable"],
  ["Xcode.app", "com.apple.dt.Xcode"],
]);
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  access: async (p: string) => {
    if (!installed.apps.has(p)) throw Object.assign(Error("missing"), { code: "ENOENT" });
  },
  stat: async (p: string) => ({ isFile: () => p === XED && installed.xed }),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => {
      child.emit("spawn");
      child.emit("close", 0);
    });
    return child;
  }),
  execFile: vi.fn((cmd: string, args: string[], _options: unknown, done: (err: Error | null, stdout?: string) => void) => {
    if (cmd === "mdfind") return queueMicrotask(() => done(null, args[0].includes("com.apple.dt.Xcode") ? XCODE : ""));
    if (args.includes("CFBundleIdentifier")) {
      return queueMicrotask(() => done(null, bundles.get(args.at(-1)!.split("/").at(-3)!)));
    }
    if (cmd === XED) installed.onXed();
    queueMicrotask(() =>
      cmd === XED && !installed.xedFails ? done(null, "") : done(new Error(`${cmd} unavailable`)),
    );
  }),
}));

let root: string;
let file: string;
const item = () => ({ root: { kind: "local", folder: root }, path: "App.swift", item: true });
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "open-apps-registry-")));
  file = join(root, "App.swift");
  writeFileSync(file, "");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  vi.clearAllMocks();
  installed.apps = new Set();
  installed.xed = true;
  installed.xedFails = false;
});

it("lists common editors, terminals and Git clients only when installed", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    installed.apps = new Set([
      "/Applications/Windsurf.app",
      "/Applications/Sublime Text.app",
      "/Applications/WebStorm.app",
      "/Applications/iTerm.app",
      "/Applications/Ghostty.app",
      "/Applications/Fork.app",
    ]);
    const ids = ((await detectOpenApps({}, {} as never)) as Array<{ id: string }>).map((app) => app.id);
    expect(ids).toEqual(expect.arrayContaining(["windsurf", "sublime-text", "webstorm", "iterm", "ghostty", "fork"]));
    expect(ids).not.toContain("warp");
    expect(ids).not.toContain("tower");
    // Finder first, Terminal last, the editors in between.
    expect(ids[0]).toBe("finder");
    expect(ids.at(-1)).toBe("terminal");
    expect(ids.indexOf("windsurf")).toBeLessThan(ids.indexOf("iterm"));
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it.each([
  ["iterm", "/Applications/iTerm.app"],
  ["warp", "/Applications/Warp.app"],
  ["fork", "/Applications/Fork.app"],
])("opens a selected file's folder in %s", async (appId, appPath) => {
  installed.apps = new Set([appPath]);
  await openInApp({ appId, ...item() }, {} as never);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", appPath, root], expect.anything());
});

it.each([
  { installedNames: ["Grok Build.app"], expected: "Grok Build.app" },
  { installedNames: ["Cursor.app"], expected: "Cursor.app" },
  { installedNames: ["Cursor.app", "Grok Build.app"], expected: "Grok Build.app" },
])("lists and opens one Grok Build editor without Spotlight for $installedNames", async ({ installedNames, expected }) => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  try {
    installed.apps = new Set(installedNames.map(name => `/Applications/${name}`));
    const apps = await detectOpenApps({}, {} as never) as Array<{ id: string; name: string }>;
    expect(apps.filter(app => app.id === "cursor")).toEqual([
      expect.objectContaining({ name: "Grok Build", kind: "ide" }),
    ]);
    await openInApp({ appId: "cursor", path: root }, {} as never);
    expect(spawn).toHaveBeenCalledWith("open", ["-a", `/Applications/${expected}`, root], expect.anything());
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

it("gives a selected file itself to an editor", async () => {
  installed.apps = new Set(["/Applications/Sublime Text.app"]);
  await openInApp({ appId: "sublime-text", ...item() }, {} as never);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", "/Applications/Sublime Text.app", file], expect.anything());
});

it("opens Xcode through the bundle's xed so it finds the project", async () => {
  installed.apps = new Set([XCODE]);
  await openInApp({ appId: "xcode", path: root }, {} as never);
  expect(execFile).toHaveBeenCalledWith(
    XED,
    [root],
    expect.objectContaining({ env: expect.objectContaining({ DEVELOPER_DIR: `${XCODE}/Contents/Developer` }) }),
    expect.any(Function),
  );
  expect(spawn).not.toHaveBeenCalled();
});

it.each([
  ["xed is missing", { xed: false }],
  ["xed fails", { xedFails: true }],
])("falls back to opening the folder in Xcode when %s", async (_case, state) => {
  installed.apps = new Set([XCODE]);
  Object.assign(installed, state);
  await openInApp({ appId: "xcode", path: root }, {} as never);
  expect(spawn).toHaveBeenCalledWith("open", ["-a", XCODE, root], expect.anything());
});

it("rechecks a Spotlight bundle if Xcode changes while xed fails", async () => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  installed.onXed.mockImplementationOnce(() => bundles.set("Xcode.app", "org.example.Other"));
  installed.xedFails = true;
  try {
    await expect(openInApp({ appId: "xcode", path: root }, {} as never)).rejects.toMatchObject({ code: "appGone" });
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    Object.defineProperty(process, "platform", platform);
    bundles.set("Xcode.app", "com.apple.dt.Xcode");
  }
});
