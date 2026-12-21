// Per-user service definitions that start one supervisor at logon or boot:
// a launchd LaunchAgent, a systemd user unit and a Task Scheduler logon task.
// The supervisor (`host service run`, or a Cloud mirror's equivalent)
// retries transient failures itself, so each manager only restarts a
// supervisor that crashed, and never one that stopped permanently.
import path from "node:path";
import { PERMANENT_SERVICE_EXITS } from "./service-exit";

export interface ServiceSpec {
  /** Unique per service on this machine, e.g. `build.zeros.host.<profileId>`. */
  label: string;
  description: string;
  /** Absolute path of the Node executable. */
  program: string;
  /** Arguments after the program, starting with the launcher's absolute path. */
  args: readonly string[];
  workingDirectory: string;
  /** A private folder for what the manager itself captures, such as a crash's stderr. */
  logDirectory: string;
  /**
   * Folders that may sit on a disk mounted after boot. systemd waits for
   * their mounts; elsewhere the supervisor waits for the folder to appear.
   */
  mounts?: readonly string[];
}

/** A control character could end a line of a definition and start another. */
const hasControl = (value: string) => [...value].some(c => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

export const hostServiceLabel = (profileId: string) => "build.zeros.host." + profileId;

export function hostServiceSpec(root: string, config: { profileId: string; node: string; launcher: string }): ServiceSpec {
  return {
    label: hostServiceLabel(config.profileId), description: "Zeros host",
    program: config.node, args: ["--no-global-search-paths", config.launcher, "host", "service", "run", "--profile", root],
    workingDirectory: root, logDirectory: path.join(root, "logs"),
    mounts: [root],
  };
}

/** Refuses values a definition cannot carry safely: relative paths, control characters, an unusual label. */
export function assertServiceSpec(spec: ServiceSpec, platform: NodeJS.Platform = process.platform): void {
  const abs = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const plain = (value: string) => value.length > 0 && value.length <= 4096 && !hasControl(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(spec.label) || !plain(spec.description)) throw new Error("Invalid service definition.");
  for (const value of [spec.program, spec.workingDirectory, spec.logDirectory]) {
    if (!plain(value) || !abs(value)) throw new Error("Invalid service definition.");
  }
  if (!spec.args.every(plain) || !(spec.mounts ?? []).every(value => plain(value) && abs(value))) throw new Error("Invalid service definition.");
}

const xml = (value: string) => value.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&apos;" })[c]!);

/**
 * `~/Library/LaunchAgents/<label>.plist`. KeepAlive restarts only an
 * unsuccessful exit. A stop leaves the host 45 seconds to drain, as systemd does.
 */
export function launchdPlist(spec: ServiceSpec): string {
  assertServiceSpec(spec, "darwin");
  const string = (value: string) => `<string>${xml(value)}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${string(spec.label)}
  <key>ProgramArguments</key>
  <array>
${[spec.program, ...spec.args].map(arg => "    " + string(arg)).join("\n")}
  </array>
  <key>WorkingDirectory</key>${string(spec.workingDirectory)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>ExitTimeOut</key><integer>45</integer>
  <key>StandardOutPath</key>${string("/dev/null")}
  <key>StandardErrorPath</key>${string(path.posix.join(spec.logDirectory, "launchd-stderr.log"))}
</dict>
</plist>
`;
}

/** One systemd value: `%` and `$` are specifiers and variables there, so both are doubled. */
const systemdText = (value: string) => value.replaceAll("%", "%%").replaceAll("$", "$$$$");
const systemdArg = (value: string) => `"${systemdText(value).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
/** A path setting (WorkingDirectory=, RequiresMountsFor=) expands specifiers but no variables, so only `%` is doubled. */
const systemdPath = (value: string) => value.replaceAll("%", "%%");
/** One path of a space-separated list setting, quoted. */
const systemdPathArg = (value: string) => `"${systemdPath(value).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;

/**
 * `~/.config/systemd/user/<label>.service`. A permanent exit is never
 * restarted; a crashed supervisor is, at most ten times in ten minutes.
 * systemd 249 has no RestartSteps, so the delay is fixed.
 */
export function systemdUnit(spec: ServiceSpec): string {
  assertServiceSpec(spec, "linux");
  return `[Unit]
Description=${systemdText(spec.description)}
After=network-online.target
${(spec.mounts ?? []).map(folder => `RequiresMountsFor=${systemdPathArg(folder)}\n`).join("")}StartLimitIntervalSec=600
StartLimitBurst=10

[Service]
Type=exec
WorkingDirectory=${systemdPath(spec.workingDirectory)}
ExecStart=${[spec.program, ...spec.args].map(systemdArg).join(" ")}
Restart=on-failure
RestartSec=30
RestartPreventExitStatus=${PERMANENT_SERVICE_EXITS.join(" ")}
KillMode=mixed
TimeoutStopSec=45

[Install]
WantedBy=default.target
`;
}

/** One argument as the Microsoft C runtime parses a command line back into argv. */
export function windowsArg(value: string): string {
  if (value && !/[\s"]/.test(value)) return value;
  let out = "\"";
  let slashes = 0;
  for (const c of value) {
    if (c === "\\") { slashes++; continue; }
    out += "\\".repeat(c === "\"" ? slashes * 2 + 1 : slashes) + c;
    slashes = 0;
  }
  return out + "\\".repeat(slashes * 2) + "\"";
}

/**
 * A logon task for `user` (`DOMAIN\name`): limited rights and the logged-on
 * session's token, so no password is saved and DPAPI can open the user's
 * keys. One instance; no time limit; it keeps running on battery.
 */
export function windowsTaskXml(spec: ServiceSpec, user: string): string {
  assertServiceSpec(spec, "win32");
  if (!user || user.length > 256 || hasControl(user) || /[<>&"]/.test(user)) throw new Error("Invalid service definition.");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xml(spec.description)}</Description>
    <URI>\\${xml(spec.label)}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xml(user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xml(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(windowsArg(spec.program))}</Command>
      <Arguments>${xml(spec.args.map(windowsArg).join(" "))}</Arguments>
      <WorkingDirectory>${xml(spec.workingDirectory)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}
