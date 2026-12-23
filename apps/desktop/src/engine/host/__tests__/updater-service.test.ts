import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { launchdPlist, systemdTimer, systemdUnit, windowsTaskXml } from "../service-definition";
import type { ServiceInstallDeps } from "../service-install";
import { installUpdater, removeUnusedUpdater, startUpdater, updaterLabel, updaterManages, updaterSpec } from "../updater-service";

const root = "/opt/zeros", spec = updaterSpec(root, "/opt/node/bin/node", "/srv/p/logs", 95), label = updaterLabel(root);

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
  expect(spec).toMatchObject({ label, args: ["--no-global-search-paths", "/opt/zeros/zeros.cjs", "update", "--automatic"], nightly: { hour: 3, minute: 35 } });
  const plist = launchdPlist(spec), unit = systemdUnit(spec), timer = systemdTimer(spec);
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
  installUpdater(platform === "win32" ? { ...spec, program: "C:\\node.exe", workingDirectory: "C:\\z", logDirectory: "C:\\p" } : spec, deps);
  if (setup) expect(calls).toContain(setup);
  expect(calls.filter(call => /restart|\/Run|kickstart|start --no-block/.test(call))).toEqual([]);
  calls.length = 0;
  expect(startUpdater(root, deps)).toBe(true);
  expect(calls).toEqual([press]);
});

it("goes with the last host service of its installation", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "zu-"))), units = join(dir, ".config/systemd/user");
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(units, { recursive: true });
  const host = (name: string, launcher: string) => writeFileSync(join(units, `build.zeros.host.${name}.service`),
    `ExecStart="/n" "--no-global-search-paths" "${launcher}" "host" "service" "run" "--profile" "/p"\n`);
  const { calls, deps } = manager("linux"), inventory = { platform: "linux" as const, home: dir };
  host("a", "/opt/zeros/zeros.cjs");
  host("b", "/elsewhere/zeros.cjs");
  removeUnusedUpdater(root, deps, inventory);
  expect(calls).toEqual([]);
  rmSync(join(units, "build.zeros.host.a.service"));
  removeUnusedUpdater(root, deps, inventory);
  expect(calls).toContain(`systemctl --user disable --now ${label}.timer`);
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
