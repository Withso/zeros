import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLOUD_V2_WORKER_STATE } from "./checkpoint.js";
import { cloudV2PreviewResourceScope } from "./resource-names.js";
import { WORKER_UNIT, WORKER_WATCHDOG_SERVICE, WORKER_WATCHDOG_TIMER, cloudV2Runtime, installRuntimeCommand, prepareRuntimeCommand } from "./runtime.js";

const sha256 = "a".repeat(64);
const url = "https://r2.example.test/bucket/cloud-v2/runtime/aaa.tar.gz?X-Amz-Signature=abc&X-Amz-Expires=900";

it("presigns only the preview lease's archive paths", async () => {
  const store = { endpoint: "https://r2.example.test", bucket: "fixture", accessKeyId: "fixture", secretAccessKey: "fixture" };
  const otherSha = "b".repeat(64);
  for (const lease of ["0123456789ab", "fedcba987654"]) {
    const scope = cloudV2PreviewResourceScope({ kind: "preview", id: "ab12cd34", slot: "zd-1", lease, commit: "c".repeat(40) });
    const runtime = cloudV2Runtime(sha256, store, scope);
    const pinned = new URL(await runtime.url());
    expect(pinned.pathname).toBe(`/fixture/cloud-v2/runtime/zeros-dev-ab12cd34-${lease}/${sha256}.tar.gz`);
    expect(pinned.searchParams.get("X-Amz-Signature")).toBeTruthy();
    expect(new URL(await runtime.url(otherSha)).pathname).toBe(`/fixture/cloud-v2/runtime/zeros-dev-ab12cd34-${lease}/${otherSha}.tar.gz`);
  }
  expect(new URL(await cloudV2Runtime(sha256, store).url()).pathname).toBe(`/fixture/cloud-v2/runtime/${sha256}.tar.gz`);
});

describe("cloud v2 runtime install", () => {
  it("downloads a missing runtime once, checks its sha256 and points the worker at it", () => {
    const command = installRuntimeCommand({ sha256, url });
    expect(command.startsWith("bash -c '")).toBe(true);
    // The script is one quoted argument that bash parses cleanly.
    execFileSync("bash", ["-c", `set -- ${command.slice("bash -c ".length)}; bash -n -c "$1"`]);
    const script = execFileSync("bash", ["-c", `set -- ${command.slice("bash -c ".length)}; printf %s "$1"`], { encoding: "utf8" });
    expect(script).toContain(`dir=/opt/zeros/runtime/${sha256}`);
    expect(script).toContain('if [ ! -f "$dir/.complete" ]');
    expect(script).toContain(`printf '%s  %s\\n' ${sha256} "$tmp/runtime.tar.gz" | sha256sum -c --status`);
    expect(script).toContain(`'${url}'`);
    expect(script).toContain("sudo -n mv -T /opt/zeros/worker.next /opt/zeros/worker");
    expect(script).toContain("systemctl try-restart zeros-worker.service");
  });

  it("leaves an unchanged VM untouched without any privileged command, and keeps compiled code only for the current runtime", () => {
    const root = mkdtempSync(join(tmpdir(), "zeros-runtime-")), bin = join(root, "bin"), log = join(root, "sudo.log");
    try {
      for (const dir of [bin, join(root, "opt/zeros"), join(root, "etc/systemd/system"), join(root, "etc/profile.d"), join(root, "payload")]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(root, "payload/worker.mjs"), "export {};\n");
      execFileSync("tar", ["-czf", join(root, "runtime.tar.gz"), "-C", join(root, "payload"), "."]);
      const digest = createHash("sha256").update(readFileSync(join(root, "runtime.tar.gz"))).digest("hex");
      writeFileSync(join(bin, "sudo"), `#!/bin/bash\necho "$*" >> ${log}\n[ "$1" = -n ] && shift\nexec "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bin, "systemctl"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "chown"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "curl"), `#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\ncp ${join(root, "runtime.tar.gz")} "$out"\n`, { mode: 0o755 });
      const script = execFileSync("bash", ["-c", `set -- ${installRuntimeCommand({ sha256: digest, url }).slice("bash -c ".length)}; printf %s "$1"`], { encoding: "utf8" })
        .replaceAll("/opt/zeros", join(root, "opt/zeros")).replaceAll("/etc/systemd/system", join(root, "etc/systemd/system"))
        .replaceAll("/etc/profile.d", join(root, "etc/profile.d")).replaceAll("/home/user/.cache", join(root, "cache"));
      const cache = join(root, "cache/zeros/node-compile-cache"), entry = join(cache, "v24-x64-tag-1000/entry");
      // The previous runtime's compiled code is removed before the restart.
      mkdirSync(dirname(entry), { recursive: true }); writeFileSync(entry, "previous runtime");
      const run = () => execFileSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(run()).toContain("runtime-changed");
      expect(readlinkSync(join(root, "opt/zeros/worker"))).toBe(join(root, `opt/zeros/runtime/${digest}`));
      expect(existsSync(cache)).toBe(false);
      mkdirSync(dirname(entry), { recursive: true }); writeFileSync(entry, "current runtime");
      const privileged = readFileSync(log, "utf8");
      expect(privileged.length).toBeGreaterThan(0);
      // A resumed VM with the same runtime, unit and profile: no sudo, no lock, no rewrite.
      expect(run()).not.toContain("runtime-changed");
      expect(readFileSync(log, "utf8")).toBe(privileged);
      // Anything out of date takes the full path again.
      writeFileSync(join(root, "etc/profile.d/zeros-worker.sh"), "stale\n");
      run();
      expect(readFileSync(log, "utf8").length).toBeGreaterThan(privileged.length);
      // Neither path discards the current runtime's compiled code.
      expect(readFileSync(entry, "utf8")).toBe("current runtime");
      const unitPath = join(root, "etc/systemd/system/zeros-worker.service");
      const unit = readFileSync(unitPath, "utf8");
      expect(unit).toContain("\nOOMPolicy=continue\n");
      // A snapshot with the old policy needs a reload, never a worker restart.
      writeFileSync(unitPath, unit.replace("OOMPolicy=continue\n", ""));
      const beforeRepair = readFileSync(log, "utf8");
      expect(run()).not.toContain("runtime-changed");
      const repair = readFileSync(log, "utf8").slice(beforeRepair.length);
      expect(readFileSync(unitPath, "utf8")).toBe(unit);
      expect(repair).toContain("systemctl daemon-reload");
      expect(repair).not.toMatch(/(?:try-restart|restart|stop) zeros-worker/);
      expect(readFileSync(entry, "utf8")).toBe("current runtime");
      const afterRepair = readFileSync(log, "utf8");
      run();
      expect(readFileSync(log, "utf8")).toBe(afterRepair);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails, and never reports the runtime changed, when the worker's link could not be switched", () => {
    const root = mkdtempSync(join(tmpdir(), "zeros-runtime-link-")), bin = join(root, "bin");
    try {
      for (const dir of [bin, join(root, "opt/zeros"), join(root, "etc/systemd/system"), join(root, "etc/profile.d"), join(root, "payload")]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(root, "payload/worker.mjs"), "export {};\n");
      execFileSync("tar", ["-czf", join(root, "runtime.tar.gz"), "-C", join(root, "payload"), "."]);
      const digest = createHash("sha256").update(readFileSync(join(root, "runtime.tar.gz"))).digest("hex");
      // Only the link fails: under `set -e`, bash goes on past a failure partway through a `&&` list.
      writeFileSync(join(bin, "sudo"), `#!/bin/bash\n[ "$1" = -n ] && shift\n[ "$1" = ln ] && exit 1\nexec "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bin, "systemctl"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "chown"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "curl"), `#!/bin/bash\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done\ncp ${join(root, "runtime.tar.gz")} "$out"\n`, { mode: 0o755 });
      const script = execFileSync("bash", ["-c", `set -- ${installRuntimeCommand({ sha256: digest, url }).slice("bash -c ".length)}; printf %s "$1"`], { encoding: "utf8" })
        .replaceAll("/opt/zeros", join(root, "opt/zeros")).replaceAll("/etc/systemd/system", join(root, "etc/systemd/system"))
        .replaceAll("/etc/profile.d", join(root, "etc/profile.d")).replaceAll("/home/user/.cache", join(root, "cache"));
      // The system shell's startup may put /bin first, where a real sudo is: the failing one must stay the one used.
      const run = () => execFileSync("bash", ["-c", `export PATH='${bin}:${process.env.PATH}'\n${script}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      expect(() => { output = run(); }).toThrow();
      expect(output).not.toContain("runtime-changed");
      expect(existsSync(join(root, "opt/zeros/worker"))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("keeps the previous runtime on disk with no privileged command until the pin is staged beside it, then switches without a download or restart", () => {
    const root = mkdtempSync(join(tmpdir(), "zeros-runtime-keep-")), bin = join(root, "bin"), log = join(root, "commands.log");
    try {
      for (const dir of [bin, join(root, "opt/zeros"), join(root, "etc/systemd/system"), join(root, "etc/profile.d")]) mkdirSync(dir, { recursive: true });
      const archive = (name: string) => {
        mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "worker.mjs"), `export const runtime = "${name}";\n`);
        execFileSync("tar", ["-czf", join(root, `${name}.tar.gz`), "-C", join(root, name), "."]);
        return createHash("sha256").update(readFileSync(join(root, `${name}.tar.gz`))).digest("hex");
      };
      const previous = archive("previous"), pin = archive("pin");
      writeFileSync(join(bin, "sudo"), `#!/bin/bash\necho "sudo $*" >> ${log}\n[ "$1" = -n ] && shift\nexec "$@"\n`, { mode: 0o755 });
      writeFileSync(join(bin, "systemctl"), `#!/bin/bash\necho "systemctl $*" >> ${log}\n`, { mode: 0o755 });
      writeFileSync(join(bin, "chown"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(bin, "curl"), `#!/bin/bash\necho "curl $*" >> ${log}\nwhile [ $# -gt 0 ]; do case "$1" in -o) out=$2;; https://*) src=$1;; esac; shift; done\ncase "$src" in *${previous}*) cp ${join(root, "previous.tar.gz")} "$out";; *) cp ${join(root, "pin.tar.gz")} "$out";; esac\n`, { mode: 0o755 });
      const local = (command: string) => execFileSync("bash", ["-c", `set -- ${command.slice("bash -c ".length)}; printf %s "$1"`], { encoding: "utf8" })
        .replaceAll("/opt/zeros", join(root, "opt/zeros")).replaceAll("/etc/systemd/system", join(root, "etc/systemd/system"))
        .replaceAll("/etc/profile.d", join(root, "etc/profile.d")).replaceAll("/home/user/.cache", join(root, "cache"));
      const run = (command: string) => execFileSync("bash", ["-c", local(command)], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      const source = (sha: string) => `https://r2.example.test/bucket/cloud-v2/runtime/${sha}.tar.gz?X-Amz-Signature=abc`;
      const link = () => readlinkSync(join(root, "opt/zeros/worker"));
      const commands = () => existsSync(log) ? readFileSync(log, "utf8") : "";
      expect(run(installRuntimeCommand({ sha256: previous, url: source(previous) }))).toContain("runtime-changed");
      const installed = commands();
      const create = installRuntimeCommand({ sha256: pin, url: source(pin) }, { identify: true, restart: false });
      expect(run(create)).toContain(`runtime-selected ${previous}`);
      expect(commands()).toBe(installed);
      const wake = installRuntimeCommand({ sha256: pin, url: source(pin) }, { keep: previous, restart: false });
      expect(run(wake)).toContain("runtime-kept");
      expect(link()).toBe(join(root, `opt/zeros/runtime/${previous}`));
      expect(commands()).toBe(installed);
      run(prepareRuntimeCommand({ sha256: pin, url: source(pin) }));
      expect(existsSync(join(root, `opt/zeros/runtime/${pin}/.complete`))).toBe(true);
      expect(link()).toBe(join(root, `opt/zeros/runtime/${previous}`));
      const staged = commands();
      const next = run(wake);
      expect(next).toContain("runtime-changed"); expect(next).not.toContain("runtime-kept");
      expect(link()).toBe(join(root, `opt/zeros/runtime/${pin}`));
      const switched = commands().slice(staged.length);
      expect(switched).not.toContain("curl ");
      expect(switched).not.toMatch(/(?:try-restart|restart) zeros-worker/);
      expect(readFileSync(join(root, "opt/zeros/worker/worker.mjs"), "utf8")).toContain('"pin"');
      const settled = commands();
      expect(run(wake)).not.toMatch(/runtime-(?:kept|changed)/);
      expect(commands()).toBe(settled);
      // Even plausible output from a failed link read cannot select the older installation.
      const fresh = archive("fresh");
      writeFileSync(join(root, "pin.tar.gz"), readFileSync(join(root, "fresh.tar.gz")));
      writeFileSync(join(bin, "readlink"), `#!/bin/bash\necho "${link()}"\nexit 1\n`, { mode: 0o755 });
      const fallback = run(installRuntimeCommand({ sha256: fresh, url: source(fresh) }, { identify: true, restart: false }));
      expect(fallback).toContain(`runtime-selected ${fresh}`);
      expect(link()).toBe(join(root, `opt/zeros/runtime/${fresh}`));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("stops restarting a worker that keeps exiting instead of retrying it every two seconds forever", () => {
    const sections = new Map(WORKER_UNIT.split(/^(?=\[)/m).map(section => [section.slice(0, section.indexOf("\n")), section.split("\n")]));
    // Start limits belong in [Unit]; systemd keeps the [Service] spellings only for compatibility.
    expect(sections.get("[Unit]")).toEqual(expect.arrayContaining(["StartLimitIntervalSec=300", "StartLimitBurst=5"]));
    expect(sections.get("[Service]")).toEqual(expect.arrayContaining(["Restart=always", "RestartSec=2"]));
    expect(sections.get("[Service]")!.some(line => line.startsWith("StartLimit"))).toBe(false);
    expect(installRuntimeCommand({ sha256, url })).toContain(Buffer.from(WORKER_UNIT).toString("base64"));
  });

  it("refuses a malformed version or a non-https source", () => {
    expect(() => installRuntimeCommand({ sha256: "abc", url })).toThrow();
    expect(() => installRuntimeCommand({ sha256, url: "http://r2.example.test/x" })).toThrow();
    expect(() => installRuntimeCommand({ sha256, url: "https://user:pw@r2.example.test/x" })).toThrow();
  });
});

describe("cloud v2 worker watchdog", () => {
  const execStart = WORKER_WATCHDOG_SERVICE.split("\n").find(line => line.startsWith("ExecStart=/bin/sh -c '"))!;
  const quoted = execStart.slice("ExecStart=/bin/sh -c '".length, -1);
  // systemd's ExecStart unescaping: `$$` and `%%` are literal; a lone `$` or `%` would be expanded by systemd.
  const script = quoted.replace(/\$\$|%%/g, match => match[0]!);
  const heartbeat = `/home/user/${CLOUD_V2_WORKER_STATE}/heartbeat`;

  it("keeps the script literal under systemd's ExecStart expansion and runs as root from a timer", () => {
    expect(execStart.endsWith("'")).toBe(true);
    expect(quoted.replace(/\$\$|%%/g, "")).not.toMatch(/[$%]/);
    expect(script).not.toMatch(/['\\\n]/);
    execFileSync("sh", ["-n", "-c", script]);
    const sections = new Map(WORKER_WATCHDOG_TIMER.split(/^(?=\[)/m).map(section => [section.slice(0, section.indexOf("\n")), section.split("\n")]));
    expect(sections.get("[Timer]")).toEqual(expect.arrayContaining(["OnBootSec=60s", "OnUnitActiveSec=30s", "AccuracySec=5s"]));
    expect(WORKER_WATCHDOG_SERVICE).toContain("\nType=oneshot\n");
    expect(WORKER_WATCHDOG_SERVICE).not.toMatch(/^User=/m);
  });

  it("reads the worker's heartbeat, inside the state the checkpoint leaves out, only as the workspace user", () => {
    expect(script).toContain(`hd=${heartbeat}; hb=$hd/beat;`);
    expect(script.split('"$hb"')).toHaveLength(2);
    expect(script.split('"$hd"')).toHaveLength(2);
    expect(script).toContain('as_user head -c 64 -- "$hb"');
    expect(script).toContain('as_user test -w "$hd"');
    expect(script).not.toContain("systemctl kill");
  });

  /** `beats`: what successive heartbeat reads in this run return, the last repeating. */
  /** `active`: successive is-active answers in this run, the last repeating. */
  type Run = { active?: string | string[]; mains?: number[]; beat?: string | null; beats?: string[]; uptime: number };
  const children: ChildProcess[] = [];
  afterEach(() => { for (const child of children.splice(0)) child.kill("SIGKILL"); });
  const sleeper = () => { const child = spawn("sleep", ["600"], { stdio: "ignore" }); children.push(child); return child; };
  const exited = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve(child.signalCode)
    : new Promise<NodeJS.Signals | null>(resolve => child.once("exit", (_code, signal) => resolve(signal)));

  function watchdog(reader: "setpriv" | "runuser" | "refused" | "none" = "setpriv") {
    const root = mkdtempSync(join(tmpdir(), "zeros-watchdog-")), bin = join(root, "bin"), lock = join(root, "install.lock");
    mkdirSync(bin); writeFileSync(lock, "");
    // Only these tools are on the script's PATH, so the reader it finds is the one under test.
    for (const tool of ["head", "timeout", "rm", "flock"]) symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
    const stub = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\nPATH=/usr/bin:/bin\n${body}\n`, { mode: 0o755 });
    stub("systemctl", [
      'case "$1" in',
      `  is-active) n=$(($(cat ${root}/actives) + 1)); echo $n > ${root}/actives; line=$(sed -n "\${n}p" ${root}/active); [ -n "$line" ] || line=$(tail -n 1 ${root}/active); echo "$line" ;;`,
      `  show) n=$(($(cat ${root}/shows) + 1)); echo $n > ${root}/shows; line=$(sed -n "\${n}p" ${root}/mains); [ -n "$line" ] || line=$(tail -n 1 ${root}/mains); echo "$line" ;;`,
      `  kill) echo "$*" >> ${root}/unit-kills ;;`,
      "  *) exit 1 ;;",
      "esac"].join("\n"));
    stub("id", "echo 1000");
    // The sandbox user overrides file permissions, so an unwritable heartbeat folder is a flag the reader honours.
    if (reader === "setpriv" || reader === "runuser") stub(reader, [
      `echo ${reader} >> ${root}/reads`, 'while [ "$1" != -- ]; do shift; done; shift',
      'case "$1" in',
      `  test) [ ! -f ${root}/unwritable ] || exit 1 ;;`,
      `  head) n=$(($(cat ${root}/heads) + 1)); echo $n > ${root}/heads; [ ! -f ${root}/beat.$n ] || exec cat ${root}/beat.$n ;;`,
      "esac", 'exec "$@"'].join("\n"));
    if (reader === "refused") stub("setpriv", "exit 1");
    // A logging kill, so a signal the script must not send is visible without racing the target's death.
    const local = `kill() { echo "$*" >> ${root}/kills; command kill "$@"; }; ${script.replaceAll("/run/zeros-worker-watchdog", join(root, "state"))
      .replaceAll(heartbeat, join(root, "heartbeat")).replaceAll("/proc/uptime", join(root, "uptime")).replaceAll("/opt/zeros/runtime/.install.lock", lock)}`;
    const worker = sleeper();
    const run = ({ active = "active", mains = [worker.pid!], beat, beats = [], uptime }: Run) => {
      writeFileSync(join(root, "active"), `${[active].flat().join("\n")}\n`); writeFileSync(join(root, "actives"), "0\n"); writeFileSync(join(root, "heads"), "0\n");
      for (const name of readdirSync(root).filter(name => /^beat\.\d+$/.test(name))) rmSync(join(root, name));
      beats.forEach((text, index) => writeFileSync(join(root, `beat.${index + 1}`), text));
      writeFileSync(join(root, "mains"), `${mains.join("\n")}\n`); writeFileSync(join(root, "shows"), "0\n");
      writeFileSync(join(root, "uptime"), `${uptime}.37 ${uptime * 2}.10\n`);
      if (beat === null) rmSync(join(root, "heartbeat"), { recursive: true, force: true });
      else if (beat !== undefined) { mkdirSync(join(root, "heartbeat"), { recursive: true }); writeFileSync(join(root, "heartbeat/beat"), beat); }
      return execFileSync("/bin/sh", ["-c", local], { encoding: "utf8", env: { PATH: bin } });
    };
    const lines = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8").trim().split("\n") : [];
    return { root, lock, worker, run, writable: (value: boolean) => value ? rmSync(join(root, "unwritable"), { force: true }) : writeFileSync(join(root, "unwritable"), ""), kills: () => lines("kills"), unitKills: () => lines("unit-kills"), reads: () => lines("reads"),
      state: () => existsSync(join(root, "state")) ? readFileSync(join(root, "state"), "utf8") : null,
      beat: (seq: number, pid = worker.pid!) => `pid=${pid} seq=${seq}\n`, close: () => rmSync(root, { recursive: true, force: true }) };
  }
  /** Three counted runs without progress; the next counted one decides. */
  const stall = (vm: ReturnType<typeof watchdog>) => { vm.run({ beat: vm.beat(7), uptime: 60 }); for (const uptime of [90, 120, 150]) expect(vm.run({ uptime })).toBe(""); };

  it("never restarts a worker whose heartbeat advances", () => {
    const vm = watchdog();
    try {
      for (let run = 0; run < 12; run++) expect(vm.run({ beat: vm.beat(run * 3 + 1), uptime: 60 + run * 30 })).toBe("");
      expect(vm.kills()).toEqual([]);
      expect(vm.reads()).toContain("setpriv");
    } finally { vm.close(); }
  });

  it("kills the frozen worker's own process on the fourth counted run without progress, once", async () => {
    const vm = watchdog();
    try {
      stall(vm);
      expect(vm.kills()).toEqual([]);
      expect(vm.run({ uptime: 180 })).toBe("zeros-worker-watchdog: restarted stalled worker runs=4\n");
      expect(vm.kills()).toEqual([`-KILL ${vm.worker.pid}`]);
      expect(await exited(vm.worker)).toBe("SIGKILL");
      expect(vm.unitKills()).toEqual([]);
      // The restarted worker has a new pid; until it beats, the old heartbeat is not its own.
      const next = sleeper();
      for (const uptime of [210, 240, 270, 300, 330]) vm.run({ mains: [next.pid!], uptime });
      expect(vm.kills()).toHaveLength(1);
    } finally { vm.close(); }
  });

  it.each([1, 2])("never signals a replacement worker that became the unit's main process just before the kill (after %s reads)", async reads => {
    const vm = watchdog(), replacement = sleeper();
    try {
      stall(vm);
      expect(vm.run({ mains: [...Array<number>(reads).fill(vm.worker.pid!), replacement.pid!], uptime: 180 })).toBe("");
      expect(vm.kills()).toEqual([]);
      expect(vm.unitKills()).toEqual([]);
      expect([vm.worker.exitCode, replacement.exitCode, replacement.signalCode]).toEqual([null, null, null]);
    } finally { vm.close(); }
  });

  it("never kills a worker that began stopping while its heartbeat was read under the lock", () => {
    const vm = watchdog();
    try {
      stall(vm);
      // The first observation, the one under the lock, then the check just before the signal.
      expect(vm.run({ active: ["active", "active", "deactivating"], uptime: 180 })).toBe("");
      expect(vm.kills()).toEqual([]);
      expect([vm.worker.exitCode, vm.worker.signalCode]).toEqual([null, null]);
      expect(vm.run({ uptime: 210 })).toContain("runs=4");
      expect(vm.kills()).toEqual([`-KILL ${vm.worker.pid}`]);
    } finally { vm.close(); }
  });

  it("never kills a worker whose heartbeat advanced between the count and the kill", () => {
    const vm = watchdog();
    try {
      stall(vm);
      expect(vm.run({ beats: [vm.beat(7), vm.beat(8)], uptime: 180 })).toBe("");
      expect(vm.kills()).toEqual([]);
      for (const [index, uptime] of [210, 240, 270, 300].entries()) vm.run({ beat: vm.beat(9 + index), uptime });
      expect(vm.kills()).toEqual([]);
    } finally { vm.close(); }
  });

  it("treats a beat the worker can no longer replace or remove as no evidence, and counts again once it can", () => {
    const vm = watchdog();
    try {
      vm.run({ beat: vm.beat(7), uptime: 60 });
      vm.writable(false);
      for (const uptime of [90, 120, 150, 180, 210, 240]) expect(vm.run({ uptime })).toBe("");
      expect(vm.kills()).toEqual([]);
      expect(vm.state()).toBeNull();
      vm.writable(true);
      for (const uptime of [270, 300, 330, 360]) expect(vm.run({ uptime })).toBe("");
      expect(vm.run({ uptime: 390 })).toContain("runs=4");
      expect(vm.kills()).toEqual([`-KILL ${vm.worker.pid}`]);
    } finally { vm.close(); }
  });

  it("skips the kill while an install, activation or token delivery holds the runtime lock, and kills once it is released", async () => {
    const vm = watchdog();
    // The holding process itself keeps the lock, as a lifecycle command's shell does.
    const holder = spawn("sh", ["-c", 'exec 9<"$0"; flock -x 9; exec sleep 600', vm.lock], { stdio: "ignore" }); children.push(holder);
    try {
      for (const deadline = Date.now() + 5_000; spawnSync("flock", ["-n", vm.lock, "true"]).status === 0;)
        if (Date.now() > deadline) throw new Error("lock holder did not start");
      stall(vm);
      expect(vm.run({ uptime: 180 })).toBe("");
      expect(vm.kills()).toEqual([]);
      holder.kill("SIGKILL"); await exited(holder);
      expect(vm.run({ uptime: 210 })).toContain("runs=4");
      expect(vm.kills()).toEqual([`-KILL ${vm.worker.pid}`]);
    } finally { vm.close(); }
  });

  it("never kills without the runtime lock file", () => {
    const vm = watchdog();
    try {
      rmSync(vm.lock);
      stall(vm);
      for (const uptime of [180, 210, 240]) expect(vm.run({ uptime })).toBe("");
      expect(vm.kills()).toEqual([]);
    } finally { vm.close(); }
  });

  it("reads through runuser where setpriv is missing, and never kills when the workspace user cannot read the heartbeat", () => {
    const fallback = watchdog("runuser");
    try {
      stall(fallback);
      expect(fallback.run({ uptime: 180 })).toContain("runs=4");
      expect(fallback.reads()).toContain("runuser");
    } finally { fallback.close(); }
    for (const reader of ["refused", "none"] as const) {
      const vm = watchdog(reader);
      try {
        stall(vm);
        for (const uptime of [180, 210, 240]) expect(vm.run({ uptime })).toBe("");
        expect(vm.kills()).toEqual([]);
        expect(vm.state()).toBeNull();
      } finally { vm.close(); }
    }
  });

  it.each<[string, (other: number) => Partial<Run>]>([
    ["another process", other => ({ mains: [other] })], ["inactive", () => ({ active: "inactive" })], ["stopping", () => ({ active: "deactivating" })],
    ["starting", () => ({ active: "activating" })], ["without a main process", () => ({ mains: [0] })], ["never beating", () => ({ beat: null })],
    ["beating without a sequence", () => ({ beat: "pid=PID seq=\n" })], ["beating garbage", () => ({ beat: "pid=PID seq=1 x\n" })],
    ["beating as a pid prefix", () => ({ beat: "pid=1 seq=1\n" })],
  ])("never restarts a worker that is %s", (_name, overrides) => {
    const vm = watchdog(), other = sleeper();
    try {
      const extra = overrides(other.pid!);
      const beat = typeof extra.beat === "string" ? extra.beat.replace("PID", String(vm.worker.pid)) : extra.beat;
      for (let run = 0; run < 10; run++) expect(vm.run({ beat: vm.beat(3), uptime: 60 + run * 30, ...extra, ...(beat === undefined ? {} : { beat }) })).toBe("");
      expect(vm.kills()).toEqual([]);
      expect(vm.state()).toBeNull();
    } finally { vm.close(); }
  });

  it("does not count runs less than 20 s of uptime apart", () => {
    const vm = watchdog();
    try {
      vm.run({ beat: vm.beat(7), uptime: 100 });
      for (let uptime = 101; uptime < 120; uptime++) vm.run({ uptime });
      for (const uptime of [130, 160, 190]) vm.run({ uptime });
      for (let uptime = 191; uptime < 210; uptime += 3) vm.run({ uptime });
      expect(vm.kills()).toEqual([]);
      expect(vm.run({ uptime: 220 })).toContain("runs=4");
      expect(vm.kills()).toHaveLength(1);
    } finally { vm.close(); }
  });

  it("never restarts a healthy worker across a resume, even when the clocks jump and timers catch up", () => {
    const vm = watchdog();
    try {
      vm.run({ beat: vm.beat(5), uptime: 100 });
      vm.run({ uptime: 125 });
      // Resumed hours later: the first runs see the pre-freeze beat; the worker beats within 10 s.
      for (const uptime of [9100, 9101, 9102]) vm.run({ uptime });
      vm.run({ beat: vm.beat(6), uptime: 9108 });
      for (let run = 1; run < 8; run++) vm.run({ beat: vm.beat(6 + run), uptime: 9108 + run * 30 });
      expect(vm.kills()).toEqual([]);
      // Uptime that went backwards is a new baseline, never a stall.
      vm.run({ beat: vm.beat(13), uptime: 50 });
      expect(vm.state()).toBe(`${vm.worker.pid} 13 0 50\n`);
      expect(vm.kills()).toEqual([]);
    } finally { vm.close(); }
  });
});

describe("cloud v2 worker watchdog install", () => {
  function vm() {
    const root = mkdtempSync(join(tmpdir(), "zeros-watchdog-install-")), bin = join(root, "bin"), log = join(root, "commands.log");
    for (const dir of [bin, join(root, "opt/zeros"), join(root, "etc/systemd/system"), join(root, "etc/profile.d"), join(root, "run")]) mkdirSync(dir, { recursive: true });
    const archive = (name: string) => {
      mkdirSync(join(root, name), { recursive: true }); writeFileSync(join(root, name, "worker.mjs"), `export const runtime = "${name}";\n`);
      execFileSync("tar", ["-czf", join(root, `${name}.tar.gz`), "-C", join(root, name), "."]);
      const digest = createHash("sha256").update(readFileSync(join(root, `${name}.tar.gz`))).digest("hex");
      writeFileSync(join(root, `${digest}.tar.gz`), readFileSync(join(root, `${name}.tar.gz`)));
      return digest;
    };
    writeFileSync(join(bin, "sudo"), `#!/bin/bash\necho "sudo $*" >> ${log}\n[ "$1" = -n ] && shift\nexec "$@"\n`, { mode: 0o755 });
    // Only the watchdog timer keeps state; every worker unit command succeeds.
    writeFileSync(join(bin, "systemctl"), [
      "#!/bin/bash", `echo "systemctl $*" >> ${log}`, "case \"$*\" in",
      `  "is-enabled --quiet zeros-worker-watchdog.timer"|"is-active --quiet zeros-worker-watchdog.timer") [ -f ${root}/timer-on ] ;;`,
      `  "enable --now zeros-worker-watchdog.timer") touch ${root}/timer-on ;;`,
      `  "disable --now zeros-worker-watchdog.timer") rm -f ${root}/timer-on ;;`,
      "esac", ""].join("\n"), { mode: 0o755 });
    writeFileSync(join(bin, "chown"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bin, "curl"), `#!/bin/bash\necho "curl $*" >> ${log}\nwhile [ $# -gt 0 ]; do case "$1" in -o) out=$2;; https://*) src=$1;; esac; shift; done\nname=\${src%%\\?*}; cp ${root}/\${name##*/} "$out"\n`, { mode: 0o755 });
    const local = (command: string) => execFileSync("bash", ["-c", `set -- ${command.slice("bash -c ".length)}; printf %s "$1"`], { encoding: "utf8" })
      .replaceAll("/opt/zeros", join(root, "opt/zeros")).replaceAll("/etc/systemd/system", join(root, "etc/systemd/system"))
      .replaceAll("/etc/profile.d", join(root, "etc/profile.d")).replaceAll("/home/user/.cache", join(root, "cache")).replaceAll("/run/", `${join(root, "run")}/`);
    const run = (command: string) => execFileSync("bash", ["-c", local(command)], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    const commands = () => existsSync(log) ? readFileSync(log, "utf8") : "";
    const unit = (name: string) => { const path = join(root, "etc/systemd/system", name); return existsSync(path) ? readFileSync(path, "utf8") : null; };
    return { root, archive, run, commands, unit, timerOn: () => existsSync(join(root, "timer-on")), close: () => rmSync(root, { recursive: true, force: true }) };
  }
  const source = (sha: string) => `https://r2.example.test/bucket/cloud-v2/runtime/${sha}.tar.gz?X-Amz-Signature=abc`;

  it("installs the watchdog only when enabled and removes it otherwise", () => {
    const encoded = (text: string) => Buffer.from(text).toString("base64");
    const on = installRuntimeCommand({ sha256, url }, { watchdog: true }), off = installRuntimeCommand({ sha256, url });
    for (const command of [on, off]) execFileSync("bash", ["-c", `set -- ${command.slice("bash -c ".length)}; bash -n -c "$1"`]);
    expect(on).toContain(encoded(WORKER_WATCHDOG_SERVICE)); expect(on).toContain(encoded(WORKER_WATCHDOG_TIMER));
    expect(on).toContain("enable --now zeros-worker-watchdog.timer"); expect(on).not.toContain("disable --now zeros-worker-watchdog.timer");
    expect(off).not.toContain(encoded(WORKER_WATCHDOG_SERVICE)); expect(off).not.toContain(encoded(WORKER_WATCHDOG_TIMER));
    expect(off).toContain("disable --now zeros-worker-watchdog.timer"); expect(off).not.toContain("enable --now zeros-worker-watchdog.timer");
  });

  it("converges an existing VM's watchdog without a worker restart, leaves it untouched once converged, and removes it when turned off", () => {
    const f = vm();
    try {
      const pin = f.archive("pin");
      expect(f.run(installRuntimeCommand({ sha256: pin, url: source(pin) }))).toContain("runtime-changed");
      expect(f.unit("zeros-worker-watchdog.service")).toBeNull();
      const installed = f.commands();
      expect(f.run(installRuntimeCommand({ sha256: pin, url: source(pin) }))).toBe("");
      expect(f.commands().slice(installed.length)).not.toContain("sudo ");

      const enabled = installRuntimeCommand({ sha256: pin, url: source(pin) }, { watchdog: true, restart: false });
      const before = f.commands();
      expect(f.run(enabled)).toBe("");
      const converged = f.commands().slice(before.length);
      expect(f.unit("zeros-worker-watchdog.service")).toBe(WORKER_WATCHDOG_SERVICE);
      expect(f.unit("zeros-worker-watchdog.timer")).toBe(WORKER_WATCHDOG_TIMER);
      expect(converged).toContain("sudo -n systemctl daemon-reload");
      expect(converged).toContain("sudo -n systemctl enable --now zeros-worker-watchdog.timer");
      expect(converged).not.toMatch(/(?:restart|stop|kill) zeros-worker\.service/);
      expect(converged).not.toContain("curl ");
      expect(f.timerOn()).toBe(true);

      const settled = f.commands();
      expect(f.run(enabled)).toBe("");
      expect(f.commands().slice(settled.length)).not.toContain("sudo ");

      // A stopped timer or a stale unit is repaired.
      rmSync(join(f.root, "timer-on"));
      writeFileSync(join(f.root, "etc/systemd/system/zeros-worker-watchdog.service"), "stale\n");
      const stale = f.commands();
      f.run(enabled);
      expect(f.unit("zeros-worker-watchdog.service")).toBe(WORKER_WATCHDOG_SERVICE);
      expect(f.commands().slice(stale.length)).toContain("sudo -n systemctl enable --now zeros-worker-watchdog.timer");
      expect(f.timerOn()).toBe(true);

      writeFileSync(join(f.root, "run/zeros-worker-watchdog"), "4242 7 2 600\n");
      const rolled = f.commands();
      expect(f.run(installRuntimeCommand({ sha256: pin, url: source(pin) }, { restart: false }))).toBe("");
      const rollback = f.commands().slice(rolled.length);
      // The timer stops first, then a run already in progress, before the units are removed.
      const order = ["sudo -n systemctl disable --now zeros-worker-watchdog.timer", "sudo -n systemctl stop zeros-worker-watchdog.service",
        "sudo -n rm -f ", "sudo -n systemctl daemon-reload"].map(command => rollback.indexOf(command));
      expect(order.every(index => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(rollback).toContain("sudo -n systemctl daemon-reload");
      expect(rollback).not.toMatch(/(?:restart|stop|kill) zeros-worker\.service/);
      expect(f.unit("zeros-worker-watchdog.service")).toBeNull();
      expect(f.unit("zeros-worker-watchdog.timer")).toBeNull();
      expect(existsSync(join(f.root, "run/zeros-worker-watchdog"))).toBe(false);
      expect(f.timerOn()).toBe(false);
      const off = f.commands();
      f.run(installRuntimeCommand({ sha256: pin, url: source(pin) }, { restart: false }));
      expect(f.commands().slice(off.length)).not.toContain("sudo ");
    } finally { f.close(); }
  });

  it("installs the watchdog on a VM keeping its previous runtime without downloading the pin", () => {
    const f = vm();
    try {
      const previous = f.archive("previous"), pin = f.archive("pin");
      f.run(installRuntimeCommand({ sha256: previous, url: source(previous) }));
      const kept = f.commands();
      expect(f.run(installRuntimeCommand({ sha256: pin, url: source(pin) }, { keep: previous, restart: false, watchdog: true }))).toContain("runtime-kept");
      expect(f.commands().slice(kept.length)).not.toContain("curl ");
      expect(f.unit("zeros-worker-watchdog.timer")).toBe(WORKER_WATCHDOG_TIMER);
      expect(f.timerOn()).toBe(true);
    } finally { f.close(); }
  });
});
