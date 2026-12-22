import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { chooseRendererProfile } from "../renderer-profile-location";
import { assertLocalOverrideIsolated } from "../storage-identity";
import { bindTranscriptPaintBenchmarkProfile } from "../transcript-paint-benchmark-profile.cjs";

// Runs main.ts's benchmark profile setup and Chromium relocation against scratch roots.
// Installed channels must keep main's session location, legacy hop and marker;
// the development family only creates its own session folder.
const roots: string[] = [];
function scratch() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-session-data-")));
  roots.push(root);
  return root;
}

function snapshotFiles(root: string, prefix = ""): Array<[string, string]> {
  return fs.readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const relative = path.join(prefix, entry.name);
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory()) return snapshotFiles(fullPath, relative);
    return entry.isFile() ? [[relative, fs.readFileSync(fullPath).toString("hex")] as [string, string]] : [];
  }).sort(([left], [right]) => left.localeCompare(right));
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function relocate({
  cacheRoot,
  identity,
  local = false,
  installedDev = false,
  localSession = null,
  channel,
  slug = "",
  platform,
  dataDir = "",
  dataDirOverride,
  benchmarkMode = false,
  bindSessionData = true,
  observe,
  lock = true,
  tmpdir = os.tmpdir(),
}: {
  cacheRoot: string;
  identity: string;
  local?: boolean;
  installedDev?: boolean;
  localSession?: string | null;
  channel: string;
  slug?: string;
  platform?: string;
  dataDir?: string;
  dataDirOverride?: string;
  benchmarkMode?: boolean;
  bindSessionData?: boolean;
  observe?: (state: { pathBindings: string[]; pathReads: string[] }) => void;
  lock?: boolean;
  tmpdir?: string;
}) {
  const source = fs.readFileSync(process.env.ZEROS_MAIN_UNDER_TEST ?? "apps/desktop/electron/main.ts", "utf8");
  const extractFunction = (name: string) => {
    const start = source.indexOf(`function ${name}`);
    const end = source.indexOf("\n}\n", start);
    if (start < 0 || end < 0) throw new Error(`${name}() markers moved`);
    return source.slice(start, end + 2);
  };
  const appDataRoot = scratch();
  const set: Record<string, string> = {};
  const switches: string[][] = [];
  const pathBindings: string[] = [];
  const chooser = { calls: 0, lockCalls: 0 };
  const identityMigrations: unknown[] = [];
  const diagnostics: string[] = [];
  const performanceMarks: string[] = [];
  const cacheAccesses: string[] = [];
  const pathReads: string[] = [];
  const trackedFs = new Proxy(fs, {
    get(target, property) {
      const value = Reflect.get(target, property) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        for (const arg of args) {
          if (typeof arg !== "string") continue;
          const resolved = path.resolve(arg);
          if (resolved === path.resolve(cacheRoot) || resolved.startsWith(path.resolve(cacheRoot) + path.sep))
            cacheAccesses.push(String(property) + ":" + arg);
        }
        return Reflect.apply(value, target, args);
      };
    },
  });
  const code = [
    extractFunction("markTranscriptBenchmarkProcessStart"),
    "markTranscriptBenchmarkProcessStart();",
    extractFunction("assertTranscriptPaintBenchmarkProfileIsolated"),
    extractFunction("configureTranscriptPaintBenchmarkProfile"),
    `const transcriptPaintBenchmarkMode = configureTranscriptPaintBenchmarkProfile();`,
    extractFunction("migrateLegacyElectronIdentityForLaunch"),
    "migrateLegacyElectronIdentityForLaunch();",
    extractFunction("relocateChromiumCache"),
    "relocateChromiumCache();",
    extractFunction("markTranscriptBenchmarkWindowShown"),
    "markTranscriptBenchmarkWindowShown();",
  ].join("\n");
  observe?.({ pathBindings, pathReads });
  vm.runInNewContext(transformSync(code, { loader: "ts" }).code, {
    app: {
      commandLine: {
        appendSwitch: (...args: string[]) => switches.push(args),
        hasSwitch: (name: string) => benchmarkMode && name === "zeros-transcript-paint-benchmark",
      },
      getPath: (name: string) => {
        pathReads.push(name);
        if (name === "cache") return cacheRoot;
        if (name === "appData") return path.join(appDataRoot, "app-data");
        if (name === "sessionData") return set.sessionData ?? path.join(cacheRoot, identity);
        if (name === "userData") return set.userData ?? (dataDirOverride ?? dataDir);
        return "";
      },
      setName: () => {},
      setPath: (name: string, value: string) => {
        pathBindings.push(name);
        if (name !== "sessionData" || bindSessionData) set[name] = value;
      },
    },
    appIdentity: () => identity,
    zerosLocalSessionDataDir: () => localSession,
    IS_LOCAL_DEVELOPMENT: local,
    installedDevProfile: () => installedDev,
    INSTANCE_SLUG: slug,
    process: { platform, env: { ZEROS_CHANNEL: channel, ...(dataDirOverride ? { ZEROS_DATA_DIR: dataDirOverride } : {}) } },
    CHANNEL_NAME: "Zeros Alpha",
    zerosDataDir: () => dataDirOverride ?? dataDir,
    INSTANCE_LABEL: "",
    chooseRendererProfile: (inputs: Parameters<typeof chooseRendererProfile>[0]) => {
      chooser.calls++;
      return chooseRendererProfile(inputs);
    },
    holdSingleInstanceLock: () => {
      chooser.lockCalls++;
      return lock;
    },
    zerosRendererProfileDir: () => path.join(dataDirOverride ?? dataDir, "electron"),
    realProfileRoots: () => ({ profileRoots: [], appData: path.join(appDataRoot, "app-data") }),
    assertLocalOverrideIsolated: (override: string, roots: { profileRoots: string[]; appData: string }, label?: string) =>
      assertLocalOverrideIsolated(override, {
        ...roots,
        profileRoots: [...roots.profileRoots, path.join(cacheRoot, identity)],
      }, label),
    bindTranscriptPaintBenchmarkProfile,
    migrateElectronIdentity: (config: unknown) => identityMigrations.push(config),
    rendererProfileDiagnostics: diagnostics,
    performance: {
      timeOrigin: 100,
      now: () => 1,
      mark: (name: string) => performanceMarks.push(name),
    },
    fs: trackedFs,
    os: { tmpdir: () => tmpdir },
    path,
    console: { log() {}, error() {}, warn() {} },
  });
  return { sessionData: set.sessionData, switches, chooser, diagnostics, cacheAccesses, pathReads, pathBindings, identityMigrations, performanceMarks };
}

describe("Chromium session data before ready", () => {
  it("opens installed Dev in its own session without importing a hosted Dev profile", () => {
    const cacheRoot = scratch(), dataDir = scratch();
    const prior = path.join(cacheRoot, "design.zeros.app.dev", "Local Storage");
    fs.mkdirSync(prior, { recursive: true });
    fs.writeFileSync(path.join(prior, "keep"), "unchanged");
    const before = snapshotFiles(cacheRoot);
    const result = relocate({ cacheRoot, identity: "com.zeros.dev._installed", platform: "darwin",
      channel: "dev", dataDir, installedDev: true });
    expect(result.sessionData).toBe(path.join(dataDir, "electron"));
    expect(result.identityMigrations).toEqual([]);
    expect(snapshotFiles(cacheRoot)).toEqual(before);
    expect(snapshotFiles(dataDir)).toEqual([]);
  });

  it("keeps startup performance marks absent outside benchmark mode", () => {
    const result = relocate({
      cacheRoot: scratch(),
      identity: "com.zeros",
      channel: "stable",
      platform: "linux",
    });

    expect(result.performanceMarks).toEqual([]);
  });

  it("records startup performance marks only for the isolated benchmark", () => {
    const result = relocate({
      cacheRoot: scratch(),
      identity: "com.zeros",
      channel: "stable",
      platform: "linux",
      dataDirOverride: scratch(),
      benchmarkMode: true,
    });

    expect(result.performanceMarks).toEqual([
      "zeros:main:process-start",
      "zeros:main:window-shown",
    ]);
  });

  it.each([["stable", "com.zeros"], ["alpha", "com.zeros.alpha"]])(
    "keeps %s's session at Caches/<id> and copies main's durable stores from design.zeros.app once",
    (channel, id) => {
      const cacheRoot = scratch();
      const old = path.join(cacheRoot, "design.zeros.app");
      fs.mkdirSync(path.join(old, "Local Storage", "leveldb"), { recursive: true });
      fs.writeFileSync(path.join(old, "Local Storage", "leveldb", "000003.log"), "draft");
      fs.mkdirSync(path.join(old, "GPUCache"));
      const first = relocate({ cacheRoot, identity: id, channel });
      const target = path.join(cacheRoot, id);
      expect(first.sessionData).toBe(target);
      expect(first.switches).toEqual([["disk-cache-size", String(250 * 1024 * 1024)]]);
      expect(fs.readFileSync(path.join(target, "Local Storage", "leveldb", "000003.log"), "utf8")).toBe("draft");
      expect(fs.existsSync(path.join(target, ".zeros-session-migrated"))).toBe(true);
      expect(fs.readFileSync(path.join(old, "Local Storage", "leveldb", "000003.log"), "utf8")).toBe("draft");
      fs.writeFileSync(path.join(old, "Local Storage", "leveldb", "000003.log"), "newer");
      relocate({ cacheRoot, identity: id, channel });
      expect(fs.readFileSync(path.join(target, "Local Storage", "leveldb", "000003.log"), "utf8")).toBe("draft");
    },
  );

  // Final review: hosted development keeps main's session and its old hop.
  it.each([["", "com.zeros.dev", "design.zeros.app.dev"], ["feature", "com.zeros.dev.feature", "design.zeros.app.dev.feature"]])(
    "keeps hosted Dev's session at Caches/<id> and main's hop from its old folder (instance '%s')",
    (slug, id, oldName) => {
      const cacheRoot = scratch();
      fs.mkdirSync(path.join(cacheRoot, oldName, "Local Storage"), { recursive: true });
      fs.writeFileSync(path.join(cacheRoot, oldName, "Local Storage", "x"), "draft");
      expect(relocate({ cacheRoot, identity: id, channel: "dev", slug }).sessionData).toBe(path.join(cacheRoot, id));
      expect(fs.readFileSync(path.join(cacheRoot, id, "Local Storage", "x"), "utf8")).toBe("draft");
    },
  );

  it("gives a new Local identity <data>/electron, and a legacy one its cache folder, moving nothing", () => {
    const cacheRoot = scratch();
    const localSession = path.join(scratch(), "instances", "a123456789abcdef", "electron");
    fs.mkdirSync(path.join(cacheRoot, "design.zeros.app", "Local Storage"), { recursive: true });
    const id = "com.zeros.local.a123456789abcdef";
    expect(relocate({ cacheRoot, identity: id, channel: "dev", local: true, localSession }).sessionData).toBe(localSession);
    expect(fs.readdirSync(localSession)).toEqual([]);
    expect(relocate({ cacheRoot, identity: id, channel: "dev", local: true }).sessionData).toBe(path.join(cacheRoot, id));
    expect(fs.readdirSync(cacheRoot).sort()).toEqual([id, "design.zeros.app"].sort());
  });

  describe("macOS profile beside the data folder", () => {
    function installed() {
      const home = scratch();
      const cacheRoot = path.join(home, "Library", "Caches");
      const dataDir = path.join(home, "Library", "Application Support", "com.zeros");
      fs.mkdirSync(cacheRoot, { recursive: true });
      fs.mkdirSync(dataDir, { recursive: true });
      const cache = path.join(cacheRoot, "com.zeros");
      fs.mkdirSync(path.join(cache, "Local Storage", "leveldb"), { recursive: true });
      fs.writeFileSync(path.join(cache, "Local Storage", "leveldb", "000003.log"), "draft");
      fs.writeFileSync(path.join(cache, ".zeros-session-migrated"), "older hop done");
      return { cacheRoot, dataDir, cache, electron: path.join(dataDir, "electron") };
    }

    it("selects <data dir>/electron and runs none of main's Caches code", () => {
      const at = installed();
      const result = relocate({ cacheRoot: at.cacheRoot, identity: "com.zeros", channel: "stable", platform: "darwin", dataDir: at.dataDir });
      expect(result.sessionData).toBe(at.electron);
      expect(result.switches).toEqual([["disk-cache-size", String(250 * 1024 * 1024)]]);
      expect(fs.existsSync(at.cache)).toBe(false);
      expect(fs.readFileSync(path.join(at.electron, ".zeros-session-migrated"), "utf8")).toBe("older hop done");
      expect(fs.readFileSync(path.join(at.electron, "Local Storage", "leveldb", "000003.log"), "utf8")).toBe("draft");
      expect(result.diagnostics.join("\n")).toMatch(/moved from/);
      const again = relocate({ cacheRoot: at.cacheRoot, identity: "com.zeros", channel: "stable", platform: "darwin", dataDir: at.dataDir });
      expect(again.sessionData).toBe(at.electron);
      expect(again.chooser.lockCalls).toBe(1);
      expect(fs.existsSync(at.cache)).toBe(false);
    });

    it("keeps hosted Dev's per-instance identity on its own data folder", () => {
      const home = scratch();
      const cacheRoot = path.join(home, "Library", "Caches");
      const dataDir = path.join(home, "Library", "Application Support", "com.zeros.dev.feature");
      fs.mkdirSync(path.join(cacheRoot, "com.zeros.dev.feature", "GPUCache"), { recursive: true });
      fs.writeFileSync(path.join(cacheRoot, "com.zeros.dev.feature", ".zeros-session-migrated"), "x");
      fs.mkdirSync(dataDir, { recursive: true });
      const result = relocate({ cacheRoot, identity: "com.zeros.dev.feature", channel: "dev", slug: "feature", platform: "darwin", dataDir });
      expect(result.sessionData).toBe(path.join(dataDir, "electron"));
      expect(fs.existsSync(path.join(dataDir, "electron", "GPUCache"))).toBe(true);
    });

    it.each([false, true])("without the lock runs on a new temp folder and touches neither profile (moved before: %s)", (moved) => {
      const at = installed();
      if (moved) relocate({ cacheRoot: at.cacheRoot, identity: "com.zeros", channel: "stable", platform: "darwin", dataDir: at.dataDir });
      const profile = moved ? at.electron : at.cache;
      const before = fs.readdirSync(profile).sort();
      const mtime = fs.statSync(profile).mtimeMs;
      const tmpdir = scratch();
      const result = relocate({ cacheRoot: at.cacheRoot, identity: "com.zeros", channel: "stable", platform: "darwin", dataDir: at.dataDir, lock: false, tmpdir });
      expect(path.dirname(result.sessionData)).toBe(tmpdir);
      expect(path.basename(result.sessionData)).toMatch(/^zeros-second-instance-/);
      expect(fs.readdirSync(result.sessionData)).toEqual([]);
      expect(fs.readdirSync(profile).sort()).toEqual(before);
      expect(fs.statSync(profile).mtimeMs).toBe(mtime);
      expect(fs.existsSync(moved ? at.cache : at.electron)).toBe(false);
    });

    it("lets main's older hop fill Caches first, then moves on the next launch", () => {
      const home = scratch();
      const cacheRoot = path.join(home, "Library", "Caches");
      const dataDir = path.join(home, "Library", "Application Support", "com.zeros");
      fs.mkdirSync(path.join(cacheRoot, "design.zeros.app", "Local Storage"), { recursive: true });
      fs.writeFileSync(path.join(cacheRoot, "design.zeros.app", "Local Storage", "x"), "oldest draft");
      fs.mkdirSync(dataDir, { recursive: true });
      const first = relocate({ cacheRoot, identity: "com.zeros", channel: "stable", platform: "darwin", dataDir });
      expect(first.sessionData).toBe(path.join(cacheRoot, "com.zeros"));
      expect(fs.readFileSync(path.join(cacheRoot, "com.zeros", "Local Storage", "x"), "utf8")).toBe("oldest draft");
      const second = relocate({ cacheRoot, identity: "com.zeros", channel: "stable", platform: "darwin", dataDir });
      expect(second.sessionData).toBe(path.join(dataDir, "electron"));
      expect(fs.readFileSync(path.join(dataDir, "electron", "Local Storage", "x"), "utf8")).toBe("oldest draft");
    });

    it.each([
      ["linux", undefined],
      ["win32", undefined],
    ])("on %s without override runs main's cache code", (platform) => {
      const at = installed();
      const before = fs.statSync(path.join(at.cache, ".zeros-session-migrated")).mtimeMs;
      const result = relocate({ cacheRoot: at.cacheRoot, identity: "com.zeros", channel: "stable", platform, dataDir: at.dataDir });
      expect(result.sessionData).toBe(at.cache);
      expect(result.chooser).toEqual({ calls: 0, lockCalls: 0 });
      expect(fs.existsSync(at.electron)).toBe(false);
      expect(fs.statSync(path.join(at.cache, ".zeros-session-migrated")).mtimeMs).toBeGreaterThanOrEqual(before);
      expect(fs.readFileSync(path.join(at.cache, ".zeros-session-migrated"), "utf8")).not.toBe("older hop done");
    });

    it("reads the fixture selection in benchmark mode and leaves channel-cache files byte-identical", () => {
      const at = installed();
      const override = scratch();
      const channelSelection = path.join(at.cache, "Local Storage", "leveldb", "selection.json");
      const fixtureSelection = path.join(override, "electron", "Local Storage", "leveldb", "selection.json");
      fs.writeFileSync(channelSelection, JSON.stringify({ activeChatId: "channel-chat", workspaceId: "channel-workspace" }));
      fs.mkdirSync(path.dirname(fixtureSelection), { recursive: true });
      fs.writeFileSync(fixtureSelection, JSON.stringify({ activeChatId: "fixture-chat", workspaceId: "fixture-workspace" }));
      const cacheBefore = snapshotFiles(at.cacheRoot);
      const result = relocate({
        cacheRoot: at.cacheRoot,
        identity: "com.zeros",
        channel: "stable",
        platform: "darwin",
        dataDir: at.dataDir,
        dataDirOverride: override,
        benchmarkMode: true,
      });

      expect(result.sessionData).toBe(path.join(override, "electron"));
      expect(JSON.parse(fs.readFileSync(path.join(result.sessionData, "Local Storage", "leveldb", "selection.json"), "utf8"))).toEqual({
        activeChatId: "fixture-chat",
        workspaceId: "fixture-workspace",
      });
      expect(JSON.parse(fs.readFileSync(channelSelection, "utf8"))).toEqual({
        activeChatId: "channel-chat",
        workspaceId: "channel-workspace",
      });
      expect(result.cacheAccesses).toEqual([]);
      expect(result.chooser).toEqual({ calls: 0, lockCalls: 0 });
      expect(result.identityMigrations).toEqual([]);
      expect(snapshotFiles(at.cacheRoot)).toEqual(cacheBefore);
    });

    it("leaves ordinary ZEROS_DATA_DIR launches on the existing channel-cache path", () => {
      const at = installed();
      const result = relocate({
        cacheRoot: at.cacheRoot,
        identity: "com.zeros",
        channel: "stable",
        platform: "linux",
        dataDir: at.dataDir,
        dataDirOverride: scratch(),
      });

      expect(result.sessionData).toBe(at.cache);
      expect(result.cacheAccesses.length).toBeGreaterThan(0);
      expect(result.identityMigrations).toHaveLength(1);
    });

    it("refuses benchmark mode without an isolated data root or verified sessionData binding", () => {
      const at = installed();
      expect(() => relocate({
        cacheRoot: at.cacheRoot,
        identity: "com.zeros",
        channel: "stable",
        platform: "linux",
        benchmarkMode: true,
      })).toThrow(/requires an isolated ZEROS_DATA_DIR/);

      expect(() => relocate({
        cacheRoot: at.cacheRoot,
        identity: "com.zeros",
        channel: "stable",
        platform: "linux",
        dataDirOverride: scratch(),
        benchmarkMode: true,
        bindSessionData: false,
      })).toThrow(/could not bind Chromium sessionData/);
    });

    it("checks the resolved renderer profile before binding paths when it aliases the channel cache", () => {
      const at = installed();
      const override = scratch();
      fs.symlinkSync(at.cache, path.join(override, "electron"), "dir");
      const cacheBefore = snapshotFiles(at.cacheRoot);
      let observed: { pathBindings: string[]; pathReads: string[] } | undefined;

      expect(() => relocate({
        cacheRoot: at.cacheRoot,
        identity: "com.zeros",
        channel: "stable",
        platform: "darwin",
        dataDirOverride: override,
        benchmarkMode: true,
        observe: (state) => { observed = state; },
      })).toThrow(/Chromium sessionData resolves to or around a real Zeros profile/);
      expect(observed?.pathBindings).toEqual([]);
      expect(observed?.pathReads).not.toContain("sessionData");
      expect(observed?.pathReads).not.toContain("userData");
      expect(fs.lstatSync(path.join(override, "electron")).isSymbolicLink()).toBe(true);
      expect(snapshotFiles(at.cacheRoot)).toEqual(cacheBefore);
    });

    it("refuses a renderer-profile symlink before creating or binding it", () => {
      const dataRoot = scratch();
      const outside = scratch();
      const rendererProfile = path.join(dataRoot, "electron");
      fs.symlinkSync(outside, rendererProfile, "dir");
      const bindings: string[] = [];
      const pathReads: string[] = [];
      const app = {
        commandLine: { hasSwitch: () => true },
        setPath: (name: string) => bindings.push(name),
        getPath: (name: string) => {
          pathReads.push(name);
          return name === "userData" ? dataRoot : rendererProfile;
        },
      };

      expect(() => bindTranscriptPaintBenchmarkProfile({
        app,
        dataRoot,
        rendererProfile,
        userDataDir: dataRoot,
      })).toThrow(/renderer profile must not be a symbolic link/);
      expect(bindings).toEqual([]);
      expect(pathReads).toEqual([]);
      expect(fs.lstatSync(rendererProfile).isSymbolicLink()).toBe(true);
    });

    it.each(["current", "legacy"])("refuses a benchmark fixture that overlaps the %s channel cache", (profile) => {
      const at = installed();
      const cacheBefore = snapshotFiles(at.cacheRoot);
      const overlappingRoot = profile === "current"
        ? path.join(at.cache, "fixture")
        : path.join(at.cacheRoot, "design.zeros.app");
      expect(() => relocate({
        cacheRoot: at.cacheRoot,
        identity: "com.zeros",
        channel: "stable",
        platform: "darwin",
        dataDirOverride: overlappingRoot,
        benchmarkMode: true,
      })).toThrow(/ZEROS_DATA_DIR/);
      expect(snapshotFiles(at.cacheRoot)).toEqual(cacheBefore);
    });
  });
});
