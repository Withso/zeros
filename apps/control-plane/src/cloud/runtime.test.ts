import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { cloudV2PreviewResourceScope } from "./resource-names.js";
import { WORKER_UNIT, cloudV2Runtime, installRuntimeCommand, prepareRuntimeCommand } from "./runtime.js";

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
