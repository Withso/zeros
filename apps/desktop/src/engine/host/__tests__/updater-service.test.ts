import { chmodSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { launchdPlist, systemdTimer, systemdUnit, windowsTaskXml } from "../service-definition";
import type { ServiceInstallDeps } from "../service-install";
import { holdFirstUpdate, readUpdateFile, UPDATE_EVERY_MS, writeUpdateFile } from "../update-files";
import { installUpdater, removeUnusedUpdater, startUpdater, updaterLabel, updaterManages, updaterSpec } from "../updater-service";

const onWindows = process.platform === "win32", root = onWindows ? "C:\\zeros" : "/opt/zeros", launcher = join(root, "zeros.cjs"), label = updaterLabel(root);
const spec = updaterSpec(root, "/opt/node/bin/node", "/srv/p/logs", 95);
/** The same as a Mac or Linux has it, whichever system runs this test. */
const unix = { ...spec, args: spec.args.map(arg => arg === launcher ? "/opt/zeros/zeros.cjs" : arg), workingDirectory: "/opt/zeros" };

/** A service manager that records what it is asked. */
function manager(platform: NodeJS.Platform) {
  const calls: string[] = [], files = new Map<string, string | Buffer>();
  const deps: ServiceInstallDeps = {
    platform, home: "/home/u", uid: 501, user: "u", env: { XDG_RUNTIME_DIR: "/run/user/501", SystemRoot: "C:\\Windows" },
    run: (file, args) => { calls.push([file.split(/[/\\]/).pop(), ...args].join(" ")); return { status: 0, stdout: "" }; },
    writeFile: (file, data) => { files.set(file, data); }, removeFile: file => { files.delete(file); },
  };
  return { calls, files, deps };
}

it("runs at sign-in and once a night, and is never kept running", () => {
  expect(spec).toMatchObject({ label, args: ["--no-global-search-paths", launcher, "update", "--automatic"], nightly: { hour: 3, minute: 35 } });
  const plist = launchdPlist(unix), unit = systemdUnit(unix), timer = systemdTimer(unix);
  expect(plist).toContain("<key>RunAtLoad</key><true/>");
  expect(plist).toMatch(/<key>Hour<\/key><integer>3<\/integer>\s*<key>Minute<\/key><integer>35<\/integer>/);
  expect(plist).not.toContain("KeepAlive");
  expect(unit).toContain("Type=oneshot\n");
  // It stops other services and waits for them, however long a download took.
  expect(unit).toContain("TimeoutStartSec=infinity\n");
  expect(unit).not.toMatch(/Restart=|\[Install\]/);
  expect(timer).toMatch(/OnStartupSec=60\nOnCalendar=\*-\*-\* 03:35:00\nPersistent=true\n/);
  const windows = windowsTaskXml({ ...spec, program: "C:\\zeros\\node.exe", args: ["C:\\zeros\\zeros.cjs"], workingDirectory: "C:\\zeros", logDirectory: "C:\\p" }, "PC\\u");
  expect(windows).toMatch(/<LogonTrigger>[\s\S]*<CalendarTrigger>[\s\S]*T03:35:00[\s\S]*<DaysInterval>1</);
  expect(windows).toContain("<StartWhenAvailable>true</StartWhenAvailable>");
});

it("gives each computer a time of its own between 2 and 5", () => {
  const times = Array.from({ length: 300 }, () => updaterSpec(root, "/n", "/l").nightly!);
  expect(times.every(({ hour, minute }) => hour >= 2 && hour < 5 && minute < 60)).toBe(true);
  expect(new Set(times.map(({ hour, minute }) => hour * 60 + minute)).size).toBeGreaterThan(50);
});

it.each([
  ["linux", `systemctl --user enable --now ${label}.timer`, `systemctl --user start --no-block ${label}.service`],
  ["darwin", `launchctl bootstrap gui/501 /home/u/Library/LaunchAgents/${label}.plist`, `launchctl kickstart gui/501/${label}`],
  ["win32", null, `schtasks.exe /Run /TN ${label}`],
] as const)("is set up on %s without starting it, and a press never ends one that runs", (platform, setup, press) => {
  const { calls, deps } = manager(platform);
  installUpdater(platform === "win32" ? { ...spec, program: "C:\\node.exe", workingDirectory: "C:\\z", logDirectory: "C:\\p" } : unix, deps);
  if (setup) expect(calls).toContain(setup);
  expect(calls.filter(call => /restart|\/Run|kickstart|start --no-block/.test(call))).toEqual([]);
  calls.length = 0;
  expect(startUpdater(root, deps)).toBe(true);
  expect(calls).toEqual([press]);
});

// The folder is a real one, so Windows checks its own.
it.each(onWindows ? ["win32"] as const : ["linux", "darwin", "win32"] as const)("isn't due while somebody sets the computer up on %s, and is by the first night", platform => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zu-"))), MIN = 60_000;
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o700);
  const { deps } = manager(platform), here = platform === "win32" ? { ...spec, program: "C:\\node.exe", logDirectory: "C:\\p" } : spec, held: (number | undefined)[] = [];
  const ended = () => readUpdateFile(dir, "update-ended")?.at, due = () => ended()! + UPDATE_EVERY_MS - Date.now();
  installUpdater({ ...here, workingDirectory: platform === "win32" ? "C:\\z" : dir }, { ...deps, run: (...args) => { held.push(ended()); return deps.run!(...args); } });
  if (platform === "win32") return expect(ended()).toBeUndefined();
  // Before the system hears of it, since that starts it.
  expect(held[0]).toBeDefined();
  expect([due() > 9 * MIN, due() <= 10 * MIN]).toEqual([true, true]);
  // One that ended an hour ago stays as it is. One from last week, or from a clock that was wrong, doesn't count.
  const hour = Date.now() - 60 * MIN; writeUpdateFile(dir, "update-ended", { at: hour }); holdFirstUpdate(dir);
  expect(ended()).toBe(hour);
  for (const at of [Date.now() - 7 * 24 * 60 * MIN, Date.now() + 24 * 60 * MIN]) { writeUpdateFile(dir, "update-ended", { at }); holdFirstUpdate(dir); expect(Math.abs(due() - 10 * MIN)).toBeLessThan(MIN); }
});

it.each(["linux", "win32"] as const)("goes with the last host service of its installation on %s", platform => {
  const hosts = new Map([["a", launcher], ["b", platform === "win32" ? "C:\\elsewhere\\zeros.cjs" : "/elsewhere/zeros.cjs"]]);
  const args = (launcher: string) => ["--no-global-search-paths", launcher, "host", "service", "run", "--profile", "/p"].map(arg => JSON.stringify(arg)).join(" ");
  const { calls, deps } = manager(platform), inventory = {
    platform, home: "/home/u", readDir: () => [...hosts.keys()].map(name => `build.zeros.host.${name}.service`),
    readFile: (file: string) => `ExecStart="/n" ${args(hosts.get(/host\.(.)\.service$/.exec(file)![1]!)!)}\n`,
    // As Task Scheduler lists them. Its own quotes keep a backslash as it is.
    run: () => ({ status: 0, stdout: [...hosts].map(([name, launcher]) => `build.zeros.host.${name}\tC:\\node.exe\t${args(launcher).replaceAll("\\\\", "\\")}`).join("\r\n") }),
  };
  removeUnusedUpdater(root, deps, inventory);
  expect(calls).toEqual([]);
  hosts.delete("a");
  removeUnusedUpdater(root, deps, inventory);
  expect(calls.some(call => platform === "win32" ? /^schtasks\.exe \/Delete /.test(call) && call.includes(label) : call === `systemctl --user disable --now ${label}.timer`)).toBe(true);
});

it("asks the system once a minute whether it runs as a service with an updater", () => {
  const { calls, deps } = manager("win32");
  let now = 1_000_000, asked = 0, supervised = true;
  const manages = updaterManages(root, "/srv/p", () => now, deps, () => { asked++; return supervised; });
  for (let second = 0; second < 60; second += 3) { expect(manages()).toBe(true); now += 3_000; }
  expect([asked, calls]).toEqual([1, [`schtasks.exe /Query /TN ${label} /FO CSV /NH`]]);
  supervised = false;
  expect([manages(), asked, calls.length]).toEqual([false, 2, 1]);
});
