import { describe, expect, it } from "vitest";
import { hostServiceLabel, launchdPlist, systemdUnit, windowsArg, windowsTaskXml, type ServiceSpec } from "../service-definition";

const profileId = "2b7e1f0c-6a4d-4c51-9a0e-3f8d2b6c1e7a";
const posix: ServiceSpec = {
  label: hostServiceLabel(profileId),
  description: "Zeros host 100% $HOME",
  program: "/opt/node 24/bin/node",
  args: ["--no-global-search-paths", "/opt/zeros/zeros.cjs", "host", "service", "run", "--profile", "/srv/it's \"a\" host"],
  workingDirectory: "/srv/it's \"a\" host",
  logDirectory: "/srv/it's \"a\" host/logs",
};

/** The Microsoft C runtime's argv parsing, for checking `windowsArg` round-trips. */
function parseWindows(line: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (line[i] === " ") i++;
    if (i >= line.length) break;
    let arg = "", quoted = false;
    for (; i < line.length && (quoted || line[i] !== " "); i++) {
      let slashes = 0;
      while (line[i] === "\\") { slashes++; i++; }
      if (line[i] === "\"") {
        arg += "\\".repeat(slashes >> 1);
        if (slashes % 2) arg += "\"";
        else quoted = !quoted;
      } else {
        arg += "\\".repeat(slashes);
        if (i < line.length) arg += line[i];
        else break;
      }
    }
    out.push(arg);
  }
  return out;
}

describe("service definitions", () => {
  it("labels each host profile's service by its profile ID, so one machine can run several", () => {
    expect(hostServiceLabel(profileId)).toBe("build.zeros.host." + profileId);
  });

  it("restarts only a crashed supervisor under launchd, and keeps its stderr in the private log folder", () => {
    const plist = launchdPlist(posix);
    expect(plist).toContain("<key>SuccessfulExit</key><false/>");
    expect(plist).toContain("<key>RunAtLoad</key><true/>");
    expect(plist).toContain("<key>ThrottleInterval</key><integer>30</integer>");
    expect(plist).toContain("<string>/srv/it&apos;s &quot;a&quot; host/logs/launchd-stderr.log</string>");
    expect(plist).toContain("<string>/opt/node 24/bin/node</string>\n    <string>--no-global-search-paths</string>");
  });

  it("keeps only the host service running after a child runs out of memory", () => {
    expect(systemdUnit(posix)).toContain("\nOOMPolicy=continue\n");
    expect(systemdUnit({ ...posix, label: "build.zeros.mirror.example" })).not.toContain("OOMPolicy=");
    expect(systemdUnit({ ...posix, nightly: { hour: 4, minute: 0 } })).not.toContain("OOMPolicy=");
  });

  it("never restarts a permanent exit under systemd, and quotes every argument", () => {
    const unit = systemdUnit(posix);
    expect(unit).toContain("RestartPreventExitStatus=2 4 5 6 7 8\n");
    expect(unit).toContain("Restart=on-failure\nRestartSec=30\n");
    expect(unit).not.toContain("RestartSteps");
    expect(unit).toContain("Description=Zeros host 100%% $$HOME\n");
    expect(unit).toContain(`ExecStart="/opt/node 24/bin/node" "--no-global-search-paths" "/opt/zeros/zeros.cjs" "host" "service" "run" "--profile" "/srv/it's \\"a\\" host"\n`);
    expect(unit).toContain("WantedBy=default.target");
    // Waits for a disk mounted after boot instead of failing on its empty mount point.
    expect(systemdUnit({ ...posix, mounts: ["/media/disk/host 1"] })).toContain('After=network-online.target\nRequiresMountsFor="/media/disk/host 1"\n');
    expect(unit).not.toContain("RequiresMountsFor");
    // Path settings expand specifiers but not variables: only `%` is doubled there.
    const odd = systemdUnit({ ...posix, workingDirectory: "/srv/a b%c$d", mounts: ["/media/a b%c$d"] });
    expect(odd).toContain("\nWorkingDirectory=/srv/a b%%c$d\n");
    expect(odd).toContain('\nRequiresMountsFor="/media/a b%%c$d"\n');
  });

  it("starts a Windows task at logon with limited rights and no saved password", () => {
    const spec: ServiceSpec = {
      ...posix, program: "C:\\Program Files\\nodejs\\node.exe", workingDirectory: "C:\\Users\\a b\\host",
      logDirectory: "C:\\Users\\a b\\host\\logs", args: ["C:\\zeros\\zeros.cjs", "--profile", "C:\\Users\\a b\\host\\", "say \"hi\""],
    };
    const task = windowsTaskXml(spec, "HOST\\a b");
    expect(task).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(task).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(task).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(task).toContain("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>");
    expect(task).not.toContain("<Password");
    const args = /<Arguments>(.*)<\/Arguments>/.exec(task)![1]!.replaceAll("&quot;", "\"").replaceAll("&amp;", "&");
    expect(parseWindows(args)).toEqual(spec.args);
  });

  it("round-trips any argument through the Windows command line", () => {
    for (const value of ["", "a", "a b", "a\\", "a b\\", "\\\\server\\share\\", "say \"hi\"", "\\\"", "x\\\\\"y", "tab\there"]) {
      expect(parseWindows(windowsArg(value))).toEqual([value]);
    }
  });

  it("refuses a relative path, a control character or an unusual label", () => {
    expect(() => systemdUnit({ ...posix, program: "node" })).toThrow();
    expect(() => systemdUnit({ ...posix, args: ["a\nExecStartPre=/bin/sh"] })).toThrow();
    expect(() => systemdUnit({ ...posix, mounts: ["relative"] })).toThrow();
    expect(() => systemdUnit({ ...posix, mounts: ["/a\nExecStartPre=/bin/sh"] })).toThrow();
    expect(() => launchdPlist({ ...posix, label: "../x" })).toThrow();
    expect(() => windowsTaskXml({ ...posix, program: "C:\\node.exe", workingDirectory: "C:\\h", logDirectory: "C:\\h\\l" }, "a<b")).toThrow();
  });
});
