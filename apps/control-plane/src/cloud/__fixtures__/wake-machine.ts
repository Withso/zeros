import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { deliverWorkerTokenCommand } from "../lifecycle.js";
import { WORKER_UNIT, WORKER_WATCHDOG_SERVICE, WORKER_WATCHDOG_TIMER, installRuntimeCommand } from "../runtime.js";

export const token = (letter: string) => `zw2w_${letter.repeat(43)}`;
export const ENABLE = "enable zeros-worker.service", TIMER = "enable --now zeros-worker-watchdog.timer";
export const UNFINISHED = "zeros-services-unfinished";
const digest = (name: string) => createHash("sha256").update(name).digest("hex");
/** The release's runtime and the one it replaced. */
export const PIN = digest("fixture"), PREVIOUS = digest("previous fixture");
const machines: { close(): Promise<void> }[] = [];
export async function closeMachines() { for (const machine of machines.splice(0)) await machine.close(); }

/** A resumed machine that has the runtime: real bash and the real install lock, and a systemctl that keeps state.
 * A stop switched its worker off. `hold` keeps a systemctl call from finishing until it is let go. The worker reads its
 * sign-in when it starts: `startedWith`, and `starts` counts them. */
export function machine(options: { watchdog?: boolean; publicKeys?: readonly string[]; runtime?: "previous" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "zeros-wake-services-")), at = (name: string) => join(root, name);
  const sha256 = options.runtime ? PREVIOUS : PIN, runtime = at(`opt/zeros/runtime/${sha256}`);
  for (const dir of ["bin", "etc/systemd/system", "etc/profile.d", "run", "home/.config/zeros", `opt/zeros/runtime/${sha256}`]) mkdirSync(at(dir), { recursive: true });
  for (const file of ["opt/zeros/runtime/.install.lock", `opt/zeros/runtime/${sha256}/.complete`]) writeFileSync(at(file), "");
  symlinkSync(runtime, at("opt/zeros/worker"));
  writeFileSync(at("log"), "");
  if (options.publicKeys) writeFileSync(at("opt/zeros/worker-auth.json"), JSON.stringify(options.publicKeys));
  const unit = (name: string) => at(`etc/systemd/system/${name}`);
  if (options.watchdog) { writeFileSync(unit("zeros-worker-watchdog.service"), WORKER_WATCHDOG_SERVICE); writeFileSync(unit("zeros-worker-watchdog.timer"), WORKER_WATCHDOG_TIMER); }
  writeFileSync(at("bin/sudo"), '#!/bin/bash\n[ "$1" = -n ] && shift\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(at("bin/systemctl"), ["#!/bin/bash", `cd ${root}`, 'echo "$*" >> log',
    'while [ -e "hold $*" ]; do sleep 0.02; done', '[ ! -e "fail $*" ] || exit 1', 'case "$*" in',
    '  "is-active zeros-worker.service") cat active 2>/dev/null || { echo inactive; exit 3; } ;;',
    '  "is-enabled --quiet zeros-worker.service") [ -e enabled ] ;;',
    '  "restart zeros-worker.service") cp home/.config/zeros/worker-token started-with; echo active > active; echo >> starts ;;',
    '  "stop zeros-worker.service") rm -f active ;;',
    `  "${ENABLE}") touch enabled ;;`, '  "disable zeros-worker.service") rm -f enabled ;;',
    '  "is-enabled --quiet zeros-worker-watchdog.timer"|"is-active --quiet zeros-worker-watchdog.timer") [ -e timer-on ] ;;',
    `  "${TIMER}") touch timer-on ;;`, '  "disable --now zeros-worker-watchdog.timer") rm -f timer-on ;;', "esac", ""].join("\n"), { mode: 0o755 });
  // Units and the profile travel as base64, so their own paths stay as they are.
  const local = (command: string) => command.replaceAll("/opt/zeros", at("opt/zeros")).replaceAll("/etc/systemd/system", at("etc/systemd/system"))
    .replaceAll("/etc/profile.d", at("etc/profile.d")).replaceAll("/home/user", at("home")).replaceAll("/run/zeros", at("run/zeros"));
  /** As Boat's exec: it answers once the command ended and nothing holds its output any more. */
  const exec = (command: string) => new Promise<{ exitCode: number | null; stdout: string }>((resolve, reject) => {
    const child = spawn("bash", ["-c", local(command)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}` } });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += String(chunk); }); child.stderr.resume();
    child.once("error", reject); child.once("close", exitCode => resolve({ exitCode, stdout }));
  });
  // The unit and profile a runtime install left. The install itself runs in runtime.test.ts, and never here.
  writeFileSync(unit("zeros-worker.service"), WORKER_UNIT);
  writeFileSync(at("etc/profile.d/zeros-worker.sh"), 'export PATH="/opt/zeros/worker/bin:$PATH"\n');
  writeFileSync(at("bin/curl"), "#!/bin/bash\nexit 1\n", { mode: 0o755 });
  const calls = () => readFileSync(at("log"), "utf8").trim().split("\n").filter(Boolean);
  const has = (name: string) => existsSync(at(name));
  const f = {
    watchReads: (problem?: "missing" | "unreadable") => {
      const cache = at("home/.cache/zeros/node-compile-cache/v24");
      mkdirSync(cache, { recursive: true });
      mkdirSync(at("opt/zeros/worker/bin"));
      writeFileSync(at("opt/zeros/worker/bin/node"), "", { mode: 0o755 });
      if (problem !== "missing") for (const file of [at("opt/zeros/worker/worker.mjs"), join(cache, "cache")])
        writeFileSync(file, "file", { mode: problem === "unreadable" ? 0 : 0o600 });
      writeFileSync(at("bin/dd"), ["#!/bin/bash", `cd ${root}`, 'file=${1#if=}',
        '[ "$2 $3" = "bs=4096 count=1" ] || exit 1', 'echo "${file##*/}" >> reads',
        'while [ -e "hold read" ]; do sleep 0.02; done', 'echo never-visible', 'exec /usr/bin/dd "$@"'].join("\n"), { mode: 0o755 });
    },
    exec, calls, has, unit: (name: string) => existsSync(unit(name)), write: (name: string, value = "") => writeFileSync(at(name), value),
    hold: (call: string) => writeFileSync(at(`hold ${call}`), ""), letGo: (call: string) => rmSync(at(`hold ${call}`)),
    /** Another runtime unpacked beside the active one, and a machine without any. */
    stage: (sha: string) => { mkdirSync(at(`opt/zeros/runtime/${sha}`), { recursive: true }); writeFileSync(at(`opt/zeros/runtime/${sha}/.complete`), ""); },
    empty: () => rmSync(at("opt/zeros"), { recursive: true }),
    fail: (call: string) => writeFileSync(at(`fail ${call}`), ""), mend: (call: string) => rmSync(at(`fail ${call}`)),
    install: (watchdog: boolean | "later") => exec(installRuntimeCommand({ sha256, url: `https://r2.example.test/bucket/${sha256}.tar.gz?X-Amz-Signature=abc` }, { restart: false, watchdog })),
    signIn: (letter: string, watchdog = true, number = "1") => exec(deliverWorkerTokenCommand(token(letter), { ZEROS_WORKSPACE_ID: "fixture" }, { watchdog, number })),
    read: (name: string) => has(name) ? readFileSync(at(name), "utf8") : null,
    startedWith: () => readFileSync(at("started-with"), "utf8"), starts: () => has("starts") ? readFileSync(at("starts"), "utf8").length : 0,
    began: (call: string) => vi.waitFor(() => expect(calls()).toContain(call), { timeout: 5_000 }),
    /** Every process of this machine has ended, detached ones too. */
    settled: () => vi.waitFor(() => expect(spawnSync("pgrep", ["-f", root], { encoding: "utf8" }).stdout).toBe(""), { timeout: 10_000 }),
    close: async () => { for (const call of [ENABLE, TIMER, "is-active zeros-worker.service", "lock", "read"]) rmSync(at(`hold ${call}`), { force: true }); await f.settled(); rmSync(root, { recursive: true, force: true }); },
  };
  machines.push(f);
  return f;
}

