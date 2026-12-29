import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { addExchangeList, exchangeList, waitingFile, type ExchangeFile } from "../../../../../../scripts/internal-release/exchange-files.mjs";
import { issuerList, signRelease, signStandalone } from "../../../../../../scripts/internal-release/sign.mjs";
import { startFile } from "../../../../../../scripts/internal-release/standalone.mjs";
import { windowsProgram } from "../../../../../../scripts/internal-release/windows-program.mjs";
import { startExchanges } from "../exchange-schedule";
import { prepareWindowsWorker, tryInstallation } from "../installation-exchange";
import { hostProfileLayout } from "../profile";
import { acquireHostProfileLock } from "../profile-lock";
import { createPrivateWindowsProfile } from "../windows-profile";

const { privateKey } = generateKeyPairSync("ed25519");
const hash = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const slashes = (file: string) => file.replaceAll("\\", "/");
const NAMES = ["node.exe", "zeros.cjs", "zeros-start.exe", "NODE-LICENSE", "bootstrap.json", "zeros.cmd"];
const place = JSON.stringify({ place: "alpha", title: "Zeros Alpha", packages: "https://github.com/o/r/releases/download/zeros-alpha/" });
/** What version 8 does when the trial asks for its help. */
const TRIED = {
  works: "",
  hangs: "setTimeout(() => {}, 120_000); return;",
  leaves: `const left = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], { detached: true, stdio: "ignore", cwd: path.dirname(process.execPath) });
    left.unref();
    fs.appendFileSync(LEFT, left.pid + "\\n");`,
};

const lockNames = ["install.lock", "run.lock", "update.lock"];
type ProcessInfo = { pid: number; name: string; start: string };
type Observation = { owner: ProcessInfo | null; children: ProcessInfo[] };
const inspectOwner = `
  $ErrorActionPreference = 'Stop'
  $workerId = WORKER_ID
  $p = Get-Process -Id $workerId -ErrorAction Stop
  $owner = @{pid=$workerId; name=$p.ProcessName; start=$p.StartTime.ToUniversalTime().ToString('o')}
`;

// PowerShell can serialize an empty pipeline as {}. Ask for an explicit array, even when no process remains.
function observation(pid: number, found: ProcessInfo[]): Observation {
  for (const entry of found) {
    if (!Number.isSafeInteger(entry.pid) || !entry.name || !Number.isFinite(Date.parse(entry.start)))
      throw new Error("Incomplete process information");
  }
  return { owner: found.find(entry => entry.pid === pid) ?? null, children: found.filter(entry => entry.pid !== pid) };
}

function observe(pid: number): Observation {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Missing worker PID");
  const script = `
    $ErrorActionPreference = 'Stop'
    $found = @(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid} OR ParentProcessId = ${pid}" | ForEach-Object {
      @{pid=[int]$_.ProcessId; name=$_.Name; start=$_.CreationDate.ToUniversalTime().ToString('o')}
    })
    ConvertTo-Json -InputObject $found -Compress -Depth 3`;
  const read = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 15000 });
  if (read.status !== 0) throw new Error("Could not read worker and child process times");
  return observation(pid, JSON.parse(read.stdout));
}

function checkInterruption(worker: ProcessInfo, { owner, children }: Observation, lockTime: number) {
  for (const child of children) {
    if (Date.parse(child.start) >= Date.parse(worker.start) && (!owner || Date.parse(child.start) < Date.parse(owner.start)))
      throw new Error(`Worker child still running: ${JSON.stringify(child)}`);
  }
  if (!owner) return "free";
  if (!(Date.parse(owner.start) > lockTime)) throw new Error(`Lock owner still running: ${JSON.stringify(owner)}`);
  return "reused";
}

// A power cut leaves files behind. Move only that process's locks beyond the two-minute margin for PID reuse.
function minutesLater(root: string, ended: number, original = new Map<string, number>(), worker?: ProcessInfo) {
  const after = worker && observe(ended);
  if (worker && after) {
    // Passing tests must also show the evidence in the Windows job.
    process.stdout.write(`Interrupted ${JSON.stringify(worker)}, after exit ${JSON.stringify(after)}\n`);
    checkInterruption(worker, after, Date.parse(worker.start));
  }
  for (const name of lockNames) {
    const file = join(root, name);
    let fd: number;
    try { fd = fs.openSync(file, "r+"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      const lock = JSON.parse(fs.readFileSync(fd, "utf8"));
      if (lock.pid !== ended) throw new Error(`${name} belongs to PID ${lock.pid}, expected the interrupted process ${ended}`);
      if (worker && after) {
        const made = new Date(lock.at).toISOString();
        process.stdout.write(`${name} made ${made}, PID ${worker.pid} ${worker.name} started ${worker.start}, after exit ${checkInterruption(worker, after, lock.at)}\n`);
      }
      const at = lock.at - 600_000;
      original.set(name + ":" + ended + ":" + at, lock.at);
      const bytes = Buffer.from(JSON.stringify({ ...lock, at }));
      if (fs.writeSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error("Short lock write");
      fs.ftruncateSync(fd, bytes.length);
    } finally { fs.closeSync(fd); }
  }
}

function reportLocks(root: string, original: Map<string, number>) {
  for (const name of lockNames) {
    const file = join(root, name);
    if (!fs.existsSync(file)) continue;
    try {
      const { pid, at } = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Number.isSafeInteger(pid) || pid < 1) continue;
      const made = new Date(original.get(name + ":" + pid + ":" + at) ?? at).toISOString();
      console.error(`${name} made ${made}, PID ${pid}`, observe(pid));
    } catch { console.error(`${name} could not be read`); }
  }
}

it("distinguishes a reused number from a surviving worker or child before moving a lock", () => {
  const worker = { pid: 71, name: "worker", start: "2026-01-01T02:00:00.000Z" };
  const later = { ...worker, name: "other", start: "2026-01-01T02:00:04.000Z" };
  const lock = Date.parse("2026-01-01T02:00:01.000Z");
  const evidence = (owner: typeof worker | null, children: (typeof worker)[] = []) =>
    checkInterruption(worker, { owner, children }, lock);
  expect(observation(worker.pid, [])).toEqual({ owner: null, children: [] });
  const child = { ...worker, name: "child", pid: 72 };
  expect(observation(worker.pid, [child, later])).toEqual({ owner: later, children: [child] });
  expect(evidence(null)).toBe("free");
  expect(evidence(later)).toBe("reused");
  expect(() => evidence(worker)).toThrow("still running");
  expect(() => evidence(null, [{ ...worker, name: "child", pid: 72 }])).toThrow("child");
});

it("leaves a replacement lock untouched when the name changes hands after reading", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "exchange-locks-"));
  const file = join(root, "install.lock");
  const replacement = JSON.stringify({ pid: process.pid, at: Date.now() });
  const times = new Map<string, number>();
  try {
    fs.writeFileSync(file, JSON.stringify({ pid: 71, at: Date.now() }));
    vi.spyOn(times, "set").mockImplementationOnce(() => {
      fs.renameSync(file, file + ".old");
      fs.writeFileSync(file, replacement);
      return times;
    });
    minutesLater(root, 71, times);
    expect(fs.readFileSync(file, "utf8")).toBe(replacement);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("ages only locks belonging to the ended worker", () => {
  const root = fs.mkdtempSync(join(tmpdir(), "exchange-locks-"));
  const run = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
  expect(run.status).toBe(0);
  try {
    const at = Date.now();
    for (const [name, pid] of [["install.lock", run.pid], ["run.lock", process.ppid], ["update.lock", process.pid]] as const)
      fs.writeFileSync(join(root, name), JSON.stringify({ pid, at }));
    expect(() => minutesLater(root, run.pid)).toThrow("run.lock");
    const made = (name: string) => JSON.parse(fs.readFileSync(join(root, name), "utf8")).at;
    expect([made("install.lock"), made("run.lock"), made("update.lock")]).toEqual([at - 600_000, at, at]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/** Real packages, programs, locks, renames and ends of processes. Only the commands for services are simulated, with a real process for each. */
describe.runIf(process.platform === "win32" && process.versions.node.startsWith("24."))("the installation's files on Windows", { timeout: 240_000 }, () => {
  let manager: string, launch: string, programs: Buffer[], sqlite: string;
  const computers: { home: string; end: () => void; report: () => void }[] = [];
  beforeAll(async () => {
    const common = { bundle: true, write: false, platform: "node", target: "node24", format: "cjs",
      banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
      define: { __ZEROS_INTERNAL_ISSUER__: JSON.stringify(issuerList([createPublicKey(privateKey)])), __ZEROS_INTERNAL_STANDALONE__: "true", __ZEROS_CLI_PLACE__: place, "import.meta.url": "entryUrl" } } as const;
    const program = (await build({ ...common, entryPoints: ["apps/desktop/electron/remote-hosts/internal-installer.ts"] })).outputFiles[0]!.text;
    // The program doesn't say why it refuses. Here it writes that down, or a failure of this test would say nothing.
    manager = program.replace(/console\.error\((\w+) instanceof \w+ \? \1\.message : fallback\)/, (line, error: string) => `${line}, process.env.TRACE && require("node:fs").appendFileSync(process.env.TRACE, (${error}.stack ?? ${error}) + "\\n")`);
    expect(manager).not.toBe(program);
    // A host whose supervisor waits, as ours does, until nobody can write to its output any more.
    launch = (await build({ ...common, stdin: { resolveDir: process.cwd(), contents: `
      import { spawn } from "node:child_process";
      import { workerLaunch } from "./apps/desktop/src/engine/host/exchange-schedule";
      const [node, program, pid] = process.argv.slice(2);
      if (pid) {
        const child = spawn(process.execPath, [__filename, node, program], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
        require("node:fs").writeFileSync(pid, String(child.pid));
        child.stdout.resume();
        child.stderr.resume();
        child.on("close", () => process.exit());
      } else {
        const { file, args, options } = workerLaunch(process.platform, node, program, "--exchange-installation");
        spawn(file, args, options).unref();
        setInterval(() => console.log("busy"), 200);
      }` } })).outputFiles[0]!.text;
    programs = [windowsProgram("windows-start.cs", "zeros-start.exe", "winexe"), windowsProgram("windows-terminal.cs", "terminal.exe")];
    const load = createRequire(import.meta.url);
    new (load("better-sqlite3"))(":memory:").close();
    sqlite = Object.keys(load.cache).find(file => file.includes("better-sqlite3") && file.endsWith(".node"))!;
  }, 120_000);

  /** Version 7 installed, 8 brought by an update, and the files that 8 exchanges lie ready beside them. */
  function computer(tried: keyof typeof TRIED) {
    const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "a b & c "))), at = (name: string) => join(home, name);
    const base = at(".local-zeros-alpha"), root = join(base, "install"), slot = (name: string) => join(root, waitingFile(name));
    const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: home, HOME: home, TRACE: at("why") };
    delete env.NODE_OPTIONS;
    const packaged = (version: number) => {
      const from = at(`.install-zeros.${version}`), later = version > 7, files = ["host.cjs", "sqlite.node", "terminal.exe", "zeros.cjs"], kept = ["node.exe", "NODE-LICENSE", "zeros.cmd", "zeros-start.exe"];
      fs.mkdirSync(from);
      const put = (name: string, data: string | Uint8Array, more = "") => { fs.writeFileSync(join(from, name), data); if (later && more) fs.appendFileSync(join(from, name), more); };
      put("host.cjs", `// ${version}`);
      put("sqlite.node", fs.readFileSync(sqlite));
      put("terminal.exe", programs[1]!);
      put("zeros.cjs", `const fs = require("node:fs"), path = require("node:path"), args = process.argv.slice(2);
        (() => {
          if (args.join(" ") === "agents --help") {
            fs.appendFileSync(${JSON.stringify(at("tried"))}, "${version}");
            ${version === 8 ? TRIED[tried].replace("LEFT", () => JSON.stringify(at("left"))) : ""}
            console.log("Usage: zeros agents list [--json]");
          }
          if (args.join(" ") === "host relay") console.log("serving");
          if (args[0] !== "say") return;
          fs.appendFileSync(${JSON.stringify(at("said"))}, JSON.stringify(args) + "\\n");
          console.log(JSON.stringify(args));
          process.exitCode = Number(args[1]);
        })();`);
      put("node.exe", fs.readFileSync(process.execPath), `runtime ${version}`);
      put("manager.cjs", manager, `\n// program ${version}`);
      put("zeros-start.exe", programs[0]!, `start ${version}`);
      put("NODE-LICENSE", `license ${version}`);
      put("zeros.cmd", startFile("win32", hash(join(from, "node.exe")), hash(join(from, "manager.cjs"))));
      addExchangeList(from, "win32", later);
      const { platform, arch } = process;
      const release = signRelease(from, { platform, arch, version, files, start: ["terminal.exe"], name: `0.4.1-alpha.${version}`, compatibility: { node: 24, protocol: 22, remote: [3], schema: 56, hostSchema: 18 } }, privateKey);
      signStandalone(from, { platform, arch, release, files: kept }, privateKey);
      return from;
    };
    const original = new Map<string, number>();
    // The supervisor waits for its worker. The worker records its own PID immediately before the simulated cut.
    const interrupted = (run: ReturnType<typeof spawnSync>) => {
      if (run.error || run.status === 0 || !fs.existsSync(at("ended"))) return;
      const { pid, parent, worker } = JSON.parse(fs.readFileSync(at("ended"), "utf8"));
      fs.rmSync(at("ended"));
      expect(pid === run.pid || parent === run.pid).toBe(true);
      expect(worker?.pid).toBe(pid);
      minutesLater(root, pid, original, worker);
    };
    const install = (from: string, more?: NodeJS.ProcessEnv) => {
      const run = spawnSync(process.execPath, [join(from, "manager.cjs"), "install-user"], { cwd: home, env: { ...env, ...more }, encoding: "utf8", timeout: 100_000 });
      interrupted(run);
      return { status: run.status, said: (run.stdout + run.stderr).trim() };
    };
    const [first, second] = [packaged(7), packaged(8)];
    expect(install(first)).toEqual({ status: 0, said: expect.stringMatching(/^Installed Zeros Alpha 0\.4\.1-alpha\.7\. /) });
    expect(install(second)).toEqual({ status: 0, said: expect.stringMatching(/Updated Zeros Alpha 0\.4\.1-alpha\.8\. /) });
    // So that the folder above it stays after an uninstall.
    fs.mkdirSync(join(base, "kept"));
    const pins: ExchangeFile[] = exchangeList(fs.readFileSync(join(root, "build-8", "zeros.cjs")), "win32")!;
    for (const name of [...pins.map(pin => pin.name), "bootstrap.json"]) fs.copyFileSync(join(second, name), slot(name));
    prepareWindowsWorker(root, pins);

    const digests = () => NAMES.map(name => hash(join(root, name)));
    const own = (from: string) => NAMES.map(name => hash(join(from, name === "zeros.cjs" ? "manager.cjs" : name)));
    const old = digests(), next = own(second);
    let third: string | undefined;
    const newer = () => third ??= packaged(9);
    const copy = (from: string, to: string) => { for (const name of fs.readdirSync(from)) fs.cpSync(join(from, name), join(to, name), { recursive: true }); };
    const keep = (name: string) => { fs.rmSync(at(name), { recursive: true, force: true }); fs.mkdirSync(at(name)); copy(root, at(name)); };
    /** A file takes its rights from its folder. That one, and each version's, are made as the installer makes them. A version that is there stays, since no exchange changes one. */
    const restore = (name = "ready") => {
      const version = (entry: string) => entry.startsWith("build-");
      if (!fs.existsSync(root)) createPrivateWindowsProfile(root);
      for (const entry of fs.readdirSync(root)) if (!version(entry) || !fs.existsSync(join(at(name), entry))) fs.rmSync(join(root, entry), { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      for (const entry of fs.readdirSync(at(name))) {
        const from = join(at(name), entry), to = join(root, entry);
        if (!version(entry)) fs.copyFileSync(from, to);
        else if (!fs.existsSync(to)) {
          createPrivateWindowsProfile(to);
          copy(from, to);
        }
      }
      for (const file of ["said", "tried", "log", "point", "ended", "why"]) fs.rmSync(at(file), { force: true });
    };
    keep("ready");

    for (const id of ["a", "b", "c"]) {
      const { dataDir } = hostProfileLayout(at(id));
      fs.mkdirSync(dataDir, { recursive: true });
      for (const file of ["host.db", "zeros.db"]) fs.writeFileSync(join(dataDir, file), "");
    }
    fs.writeFileSync(at("services.cjs"), `
      const fs = require("node:fs"), cp = require("node:child_process"), path = require("node:path");
      const at = name => path.join(__dirname, name), root = ${JSON.stringify(root)}, { spawnSync, spawn } = cp, rename = fs.renameSync;
      // Only once: whoever comes after it, the parent for one, goes on.
      const die = point => {
        if (!fs.existsSync(at("point")) || fs.readFileSync(at("point"), "utf8") !== point) return;
        fs.rmSync(at("point"));
        const script = ${JSON.stringify(inspectOwner + "$owner | ConvertTo-Json -Compress")}.replace("WORKER_ID", String(process.pid));
        const read = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 15000 });
        fs.writeFileSync(at("ended"), JSON.stringify({ pid: process.pid, parent: process.ppid, worker: read.status === 0 ? JSON.parse(read.stdout) : null }));
        process.kill(process.pid, "SIGKILL");
      };
      let count = 0;
      fs.renameSync = (from, to) => { rename(from, to); if (path.dirname(to) === root && ${JSON.stringify(NAMES)}.includes(path.basename(to))) die(String(++count)); };
      const pid = id => fs.existsSync(at("service-" + id)) && fs.readFileSync(at("service-" + id), "utf8");
      const said = line => fs.appendFileSync(at("log"), line + "\\n");
      cp.spawnSync = (file, args, options) => {
        if (args?.some(arg => String(arg).includes("Get-ScheduledTask"))) return { status: 0, stderr: "", stdout: !args.at(-1).endsWith("'build.zeros.host.'") ? "" : ["a", "b", "c"].map(id =>
          ["build.zeros.host." + id, '"' + path.join(root, "zeros-start.exe") + '"', '--no-global-search-paths "' + path.join(root, "zeros.cjs") + '" host service run --profile "' + at(id) + '" --detached'].join("\\t")).join("\\r\\n") };
        if (args?.[1] !== path.join(root, "zeros.cjs") || args[2] !== "host") return spawnSync(file, args, options);
        const id = args.at(-1).slice(-1);
        if (args[4] === "stop" && pid(id)) {
          process.kill(Number(pid(id)), "SIGKILL");
          fs.rmSync(at("service-" + id));
          said("stop " + id);
          if (!["a", "b", "c"].some(pid)) die("stopped");
        }
        if (args[4] === "start" && !pid(id)) {
          die("before start");
          const child = spawn(file, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", windowsHide: true, env: { ...process.env, NODE_OPTIONS: "" } });
          child.unref();
          fs.writeFileSync(at("service-" + id), String(child.pid));
          said("start " + id);
        }
        return { status: 0, stderr: "", stdout: pid(id) ? "enabled, running (supervisor process " + pid(id) + ")." : "enabled, not running." };
      };`);
    const simulated = { ...env, NODE_OPTIONS: `--require "${slashes(at("services.cjs"))}"` };
    const programFile = join(root, "zeros.cjs");
    const service = (verb: "start" | "stop", id: string) => {
      const run = spawnSync(process.execPath, ["-e", `require("node:child_process").spawnSync(${JSON.stringify(join(root, "node.exe"))}, ["", ${JSON.stringify(programFile)}, "host", "service", "${verb}", ${JSON.stringify(at(id))}])`], { env: simulated, encoding: "utf8" });
      expect([run.status, run.stderr]).toEqual([0, ""]);
    };
    const running = () => ["a", "b", "c"].filter(id => fs.existsSync(at("service-" + id)) && alive(Number(fs.readFileSync(at("service-" + id), "utf8")))).join("");
    const worker = (...args: string[]) => {
      const run = spawnSync(slot("worker-node"), ["--no-global-search-paths", slot("worker-program"), ...args], { cwd: home, env: simulated, encoding: "utf8", timeout: 200_000, windowsHide: true });
      interrupted(run);
      return { status: run.status, said: run.stdout + run.stderr + read("why") };
    };
    /** As a person types it, in either window. */
    const typed = (way: "cmd" | "powershell", ...args: string[]) => {
      const start = join(root, "zeros");
      const run = way === "cmd"
        ? spawnSync("cmd.exe", ["/d", "/v:on", "/s", "/c", `""${start}" ${args.map(arg => `"${arg}"`).join(" ")} & echo code !errorlevel!"`], { cwd: home, env, encoding: "utf8", timeout: 200_000, windowsVerbatimArguments: true })
        : spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", `& '${start}' ${args.map(arg => `'${arg}'`).join(" ")}; "code $LASTEXITCODE"`], { cwd: home, env, encoding: "utf8", timeout: 200_000 });
      // Its last line is the exit code, on the way that isn't for errors.
      return (run.stderr + run.stdout).trim().split(/\s*\r?\n/);
    };
    /** Holds the installed Node open, as a command in another window does. */
    const windows: ChildProcess[] = [];
    const window = async () => {
      const child = spawn(join(root, "node.exe"), ["-e", "console.log(1); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
      windows.push(child);
      await new Promise(done => { child.stdout.once("data", done); });
      return child;
    };
    const read = (name: string) => fs.existsSync(at(name)) ? fs.readFileSync(at(name), "utf8").trim() : "";
    /** Nothing of a test, also of one that failed, holds a file for the next one. */
    const end = () => {
      for (const child of windows.splice(0)) child.kill("SIGKILL");
      for (const file of ["service-a", "service-b", "service-c", "left"]) {
        for (const pid of read(file).split("\n").filter(Boolean)) try { process.kill(Number(pid), "SIGKILL"); } catch { /* It has ended. */ }
        fs.rmSync(at(file), { force: true });
      }
    };
    const dieAt = (point: string) => fs.writeFileSync(at("point"), point);
    const made = { report: () => reportLocks(root, original), home, base, root, at, slot, pins, old, next, digests, keep, restore, service, running, worker, typed, window, read, end, dieAt, install, second, simulated, own, newer };
    computers.push(made);
    return made;
  }
  const alive = (pid: number) => { try { return !!process.kill(pid, 0); } catch { return false; } };
  const left = (root: string) => fs.readdirSync(root).filter(name => name.endsWith(".tmp"));
  const ended = (child: ChildProcess) => new Promise(done => { child.once("exit", done); child.kill("SIGKILL"); });
  /** The first one is made once, since that takes most of the time. */
  let shared: ReturnType<typeof computer> | undefined;
  const ready = () => {
    shared ??= computer("works");
    shared.restore();
    return shared;
  };
  afterEach(({ task }) => {
    for (const { end, report } of computers) {
      if (task.result?.state === "fail") report();
      end();
    }
  });
  afterAll(() => { for (const { home } of computers) fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); });

  it("brings the files, starts its worker from copies of its own, and clears those away once all is done", async () => {
    const pc = ready(), launch = vi.fn(), asked: string[] = [];
    for (const name of left(pc.root)) fs.rmSync(join(pc.root, name));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const look = async () => {
      const load = async () => async (name: string) => { asked.push(name); return fs.readFileSync(join(pc.second, name)); };
      const stop = startExchanges({ installation: { root: pc.root, version: 8 } as never, idle: () => true, quiet: async () => true, managed: () => true }, load, launch, { run: () => ({ status: 0, stdout: "" }) as never });
      await vi.advanceTimersByTimeAsync(60_000);
      return stop;
    };
    let stop = await look();
    await vi.waitFor(() => { expect(launch).toHaveBeenCalled(); }, { timeout: 30_000 });
    stop?.();
    expect(launch.mock.calls).toEqual([[pc.slot("worker-node"), pc.slot("worker-program"), "--exchange-installation"]]);
    expect(asked).toEqual(["release.json", "node.exe", "manager.cjs", "zeros-start.exe", "NODE-LICENSE", "zeros.cmd", "bootstrap.json"]);
    expect([pc.digests(), hash(pc.slot("worker-node"))]).toEqual([pc.old, pc.next[0]]);
    expect(pc.worker("--exchange-installation", "--supervise")).toMatchObject({ status: 0 });
    expect(pc.digests()).toEqual(pc.next);
    stop = await look();
    await vi.waitFor(() => { expect(left(pc.root)).toEqual([]); }, { timeout: 30_000 });
    stop?.();
    expect([launch.mock.calls.length, asked.length]).toEqual([1, 7]);
  });

  const SAY = ["say", "3", "x y&z", "100%"];
  it.each(["stopped", "1", "2", "3", "4", "5", "6", "7", "before start"].map((point, i) => [point, (["cmd", "powershell"] as const)[i % 2]!, (["cmd", "powershell"] as const)[(i + 1) % 2]!] as const))(
    "serves, answers and goes away again after a power cut at step %s, from %s and %s", (point, one, other) => {
      const pc = ready();
      pc.service("start", "a");
      pc.service("start", "c");
      pc.dieAt(point);
      const { status, said } = pc.worker("--exchange-installation");
      expect([status === 0, pc.read("point"), pc.read("log").split("\n").slice(2), pc.running()], said).toEqual([false, "", ["stop a", "stop c"], ""]);
      expect(pc.digests().every((digest, i) => digest === pc.old[i])).toBe(point === "stopped");
      pc.keep("cut");
      // What the task starts at the next sign-in.
      const served = spawnSync(join(pc.root, "node.exe"), ["--no-global-search-paths", join(pc.root, "zeros.cjs"), "host", "relay"], { encoding: "utf8" });
      expect([served.status, served.stdout.trim(), served.stderr]).toEqual([0, "serving", ""]);
      pc.restore("cut");
      expect(pc.typed(one, ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
      expect(pc.read("said")).toBe(JSON.stringify(SAY));
      expect(pc.digests(), pc.read("why")).toEqual(point === "stopped" ? pc.old : pc.next);
      expect(pc.typed(one, "build-version")).toEqual(["Zeros Alpha 0.4.1-alpha.8", "code 0"]);
      if (point !== "stopped") expect(left(pc.root)).toEqual([waitingFile("restart")]);
      pc.restore("cut");
      expect(pc.typed(other, "uninstall")).toEqual([expect.stringMatching(/^Uninstalled Zeros Alpha\./), "code 0"]);
      expect(fs.readdirSync(pc.base)).toEqual(["kept"]);
    });

  it("answers while another process has the ended worker's number, and finishes with the next command after that", () => {
    const pc = ready(), lock = join(pc.root, "update.lock");
    pc.dieAt("6");
    pc.worker("--exchange-installation");
    const left = JSON.parse(fs.readFileSync(lock, "utf8")), unfinished = [...pc.next.slice(0, -1), hash(join(pc.root, NAMES.at(-1)!))];
    expect(unfinished).not.toEqual(pc.next);
    // This one has run since before the lock was made, so nothing tells it from the owner.
    fs.writeFileSync(lock, JSON.stringify({ ...left, pid: process.pid, at: Date.now() }));
    expect(pc.typed("cmd", ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
    expect([pc.digests(), pc.read("why")]).toEqual([unfinished, expect.stringContaining("Another update or roll-back")]);
    fs.writeFileSync(lock, JSON.stringify(left));
    expect(pc.typed("cmd", ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
    expect(pc.digests()).toEqual(pc.next);
  });

  it.each(["stopped", "3", "before start"])("starts what it stopped, and nothing else, when only the worker is ended at step %s", point => {
    const pc = ready();
    pc.service("start", "a");
    pc.service("start", "c");
    pc.dieAt(point);
    const { status, said } = pc.worker("--exchange-installation", "--supervise");
    expect([status === 0, pc.read("point"), pc.running(), fs.existsSync(pc.slot("restart"))], said).toEqual([false, "", "ac", false]);
    expect(pc.read("log").split("\n").sort()).toEqual(["start a", "start a", "start c", "start c", "stop a", "stop c"]);
  });

  it.each([["1", true], ["2", false]] as const)("finishes after a restart of the computer at step %s, and stops the services only while they hold the old Node", (point, stops) => {
    const pc = ready();
    pc.service("start", "a");
    pc.dieAt(point);
    const { said } = pc.worker("--exchange-installation");
    expect(pc.read("point"), said).toBe("");
    pc.service("start", "a");
    fs.rmSync(pc.at("log"));
    expect(pc.worker("--finish-installation", "--supervise")).toMatchObject({ status: 0 });
    expect([pc.digests(), pc.running(), pc.read("log")]).toEqual([pc.next, "a", stops ? "stop a\nstart a" : ""]);
  });

  it("outlives the host that starts it, and replaces the Node which that host and its supervisor ran from", async () => {
    const pc = ready();
    fs.writeFileSync(pc.at("host.cjs"), launch);
    const supervisor = spawn(join(pc.root, "node.exe"), [pc.at("host.cjs"), pc.slot("worker-node"), pc.slot("worker-program"), pc.at("service-a")], { env: pc.simulated, stdio: "ignore", windowsHide: true });
    const gone = new Promise(done => { supervisor.once("exit", done); });
    await expect.poll(() => pc.read("log"), { timeout: 150_000, interval: 500 }).toBe("stop a\nstart a");
    await gone;
    expect([pc.digests(), pc.running()]).toEqual([pc.next, "a"]);
    await expect.poll(() => { pc.typed("cmd", "build-version"); return left(pc.root); }, { timeout: 30_000, interval: 500 }).toEqual([]);
    expect(pc.install(pc.second)).toEqual({ status: 0, said: expect.stringMatching(/^Reused Zeros Alpha 0\.4\.1-alpha\.8\. /) });
  });

  it("changes nothing while a command in another window runs from the old Node, and starts the services again", async () => {
    const pc = ready(), busy = await pc.window();
    pc.service("start", "a");
    const { status, said } = pc.worker("--exchange-installation", "--supervise");
    expect([status === 0, pc.digests(), pc.running(), pc.read("log").split("\n")], said).toEqual([false, pc.old, "a", ["start a", "stop a", "start a"]]);
    await ended(busy);
    expect(pc.worker("--exchange-installation", "--supervise")).toMatchObject({ status: 0 });
    expect([pc.digests(), pc.running()]).toEqual([pc.next, "a"]);
  });

  it("answers from the old files after an interruption while something runs from them, and says why it can't go away", async () => {
    const pc = ready();
    pc.dieAt("1");
    pc.worker("--exchange-installation");
    const between = pc.digests(), busy = await pc.window();
    expect(between).not.toEqual(pc.old);
    for (const way of ["cmd", "powershell"] as const) expect(pc.typed(way, ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
    expect(pc.typed("cmd", "uninstall")).toEqual([expect.stringMatching(/^An update of Zeros isn't finished\./), "code 1"]);
    await ended(busy);
    const lock = acquireHostProfileLock({ ...hostProfileLayout(pc.root), lockFile: join(pc.root, "run.lock") });
    try {
      expect(pc.typed("cmd", "uninstall")).toEqual([expect.stringMatching(/^A host or a connection is running/), "code 1"]);
      expect(pc.install(pc.second)).toEqual({ status: 1, said: expect.stringMatching(/^A host or a connection is running/) });
      expect(pc.typed("cmd", ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
    } finally { lock.release(); }
    expect(pc.digests()).toEqual(between);
    // A file that is missing by now comes back with the install command.
    fs.rmSync(pc.slot("node.exe"));
    expect(pc.install(pc.second)).toEqual({ status: 0, said: expect.stringMatching(/^Reused /) });
    expect(pc.digests()).toEqual(pc.next);
  });

  const cut = (pc: ReturnType<typeof ready>, point: string) => {
    pc.dieAt(point);
    const { said } = pc.worker("--exchange-installation");
    expect(pc.read("point"), said).toBe("");
  };
  const served = (pc: ReturnType<typeof ready>) => spawnSync(join(pc.root, "node.exe"), ["--no-global-search-paths", join(pc.root, "zeros.cjs"), "host", "relay"], { encoding: "utf8" }).stdout.trim();
  const NINE = { status: 0, said: expect.stringMatching(/Updated Zeros Alpha 0\.4\.1-alpha\.9\. /) };

  it.each([["1", "node.exe"], ["2", "manager.cjs"], ["3", "zeros-start.exe"], ["4", "NODE-LICENSE"], ["5", "bootstrap.json"], ["6", "zeros.cmd"]] as const)(
    "is repaired by a newer package when it was cut off at step %s and its %s is lost or damaged", (point, name) => {
      const pc = ready();
      cut(pc, point);
      if (Number(point) % 2) fs.rmSync(pc.slot(name));
      else fs.writeFileSync(pc.slot(name), "damaged");
      const between = pc.digests();
      expect([pc.typed("cmd", ...SAY), pc.digests(), served(pc)]).toEqual([[JSON.stringify(SAY), "code 3"], between, "serving"]);
      expect(pc.install(pc.newer())).toEqual(NINE);
      expect([pc.digests(), served(pc)]).toEqual([pc.own(pc.newer()), "serving"]);
      expect(pc.typed("powershell", "build-version")).toEqual(["Zeros Alpha 0.4.1-alpha.9", "code 0"]);
      expect(left(pc.root).filter(file => file !== waitingFile("restart"))).toEqual([]);
      expect(pc.typed("cmd", "uninstall")).toEqual([expect.stringMatching(/^Uninstalled Zeros Alpha\./), "code 0"]);
      expect(fs.readdirSync(pc.base)).toEqual(["kept"]);
    });

  it("changes nothing for a newer package while something runs from Node, also from the one that was exchanged already, or when that package is damaged", async () => {
    const pc = ready(), all = () => fs.readdirSync(pc.root).filter(name => /\.tmp$/.test(name) || NAMES.includes(name)).map(name => [name, hash(join(pc.root, name))]);
    cut(pc, "3");
    fs.rmSync(pc.slot("zeros-start.exe"));
    const between = all(), busy = await pc.window();
    expect([pc.install(pc.newer()), all()]).toEqual([{ status: 1, said: expect.stringMatching(/^An update of Zeros isn't finished\./) }, between]);
    await ended(busy);
    const damaged = pc.at("damaged");
    fs.cpSync(pc.newer(), damaged, { recursive: true });
    fs.appendFileSync(join(damaged, "zeros-start.exe"), "x");
    expect([pc.install(damaged), all()]).toEqual([{ status: 1, said: expect.stringMatching(/^Installation in progress or existing folder unverified\./) }, between]);
    expect(pc.typed("cmd", ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
    expect(pc.install(pc.newer())).toEqual(NINE);
  });

  it.each(["1", "2", "4", "7"])("finishes that repair with the next command after a power cut at its step %s", point => {
    const pc = ready();
    cut(pc, "3");
    fs.rmSync(pc.slot("zeros-start.exe"));
    pc.dieAt(point);
    expect(pc.install(pc.newer(), pc.simulated).status).not.toBe(0);
    expect([pc.read("point"), served(pc)]).toEqual(["", "serving"]);
    expect(pc.typed("cmd", ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
    expect([pc.digests(), left(pc.root).filter(file => file !== waitingFile("restart"))], pc.read("why")).toEqual([pc.own(pc.newer()), []]);
    expect(pc.install(pc.newer())).toEqual(NINE);
  });

  it.each(["hangs", "leaves"] as const)("stops no service and changes nothing for a version that %s in its trial", tried => {
    const pc = computer(tried);
    pc.service("start", "a");
    const run = () => tryInstallation(pc.root, pc.pins, [7, 8]);
    if (tried === "hangs") expect(run).toThrow(/trial/);
    // The trial itself went well. Its Node can't be put in place while something still runs from it.
    else expect(run).toThrow(expect.objectContaining({ code: expect.stringMatching(/^E(BUSY|PERM|ACCES)$/) }));
    expect(pc.read("tried")).toBe("78");
    expect(pc.worker("--exchange-installation", "--supervise").status).not.toBe(0);
    expect([pc.digests(), pc.running(), pc.read("log")]).toEqual([pc.old, "a", "start a"]);
    expect(pc.typed("cmd", ...SAY)).toEqual([JSON.stringify(SAY), "code 3"]);
  });
});
