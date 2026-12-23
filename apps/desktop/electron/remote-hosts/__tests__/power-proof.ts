// What keeps a Mac awake, read from macOS itself: only Remote access while it is on. No agent works here, and no Relay is needed.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { runningMacHosts } from "../../../src/engine/host/direct-registration";
import { packagedEngine, packagedWriter, showMachines } from "./installed-own-mac";
import { connector, exact, until } from "./own-mac-proof";

const timeout = 20_000, minutes = 60_000;

/** Zeros' own `caffeinate` for this engine, and whether macOS lists its assertion. */
function held(engine: number) {
  const own = execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n")
    .flatMap(line => { const [, pid, command] = line.match(/^\s*(\d+)\s+(.*)$/) ?? []; return command?.trim().endsWith(`caffeinate -s -w ${engine}`) ? [pid] : []; });
  const listed = execFileSync("/usr/bin/pmset", ["-g", "assertions"], { encoding: "utf8" }).split("\n")
    .filter(line => own.some(pid => line.includes(`pid ${pid}(caffeinate)`) && line.includes("PreventSystemSleep")));
  return own.length === 1 && listed.length === 1 ? "held" : own.length || listed.length ? `unclear: ${own.length} and ${listed.length}` : "free";
}

export async function holdsPowerOnlyWhileOn({ page, engine, stage, quit }: { page: Page; engine: number; stage(step: string): void; quit(): Promise<void> }) {
  const toggle = () => page.getByRole("switch", exact("Remote access"));
  const running = () => { try { process.kill(engine, 0); return true; } catch { return false; } };
  /** It must stay so, not only pass through it. */
  const stays = async (expected: string, step: string) => {
    await until(() => held(engine) === expected, minutes);
    for (let n = 0; n < 5; n += 1) {
      await sleep(1_000);
      const now = held(engine);
      if (now !== expected || !running()) throw new Error("Unexpected power assertion");
    }
    stage(step);
  };
  await showMachines(page);
  await toggle().waitFor({ timeout });
  if (await toggle().isChecked()) throw new Error("Expected a fresh profile");
  await stays("free", "free-while-off");
  stage("confirm");
  await toggle().click({ timeout });
  await until(() => toggle().isChecked(), 150_000);
  await stays("held", "held-while-on");
  await toggle().click({ timeout });
  await until(async () => !await toggle().isChecked(), minutes);
  await stays("free", "free-once-off");
  await quit();
  await stays("free", "free-in-the-background");
}

interface KilledSeat {
  page: Page; data: string; app: string; stage(step: string): void;
  login(): Promise<boolean>; appPid(): number; open(): Promise<Page>;
}
/** Switched off and killed the moment the saved answer is gone. Names what the next start leaves on, up to five times. */
export async function killedWhileSwitchingOff({ data, app, stage, login, appPid, open, ...seat }: KilledSeat) {
  let { page } = seat;
  const engine = packagedEngine(app), answer = join(data, "personal-remote-access.json");
  const toggle = () => page.getByRole("switch", exact("Remote access"));
  const found: string[] = [];
  await showMachines(page);
  for (let n = 1; n <= 5; n += 1) {
    await toggle().waitFor({ timeout });
    stage(`confirm-${n}`);
    await toggle().click({ timeout });
    await until(() => existsSync(answer), 150_000);
    await until(login, minutes);
    const pids = [appPid(), packagedWriter(data, app).pid];
    void toggle().click({ timeout }).catch(() => {});
    for (const late = Date.now() + minutes; existsSync(answer); await sleep(1)) if (Date.now() > late) throw new Error("The switch stayed on");
    for (const pid of pids) try { process.kill(pid, "SIGKILL"); } catch { /* It ended meanwhile. */ }
    page = await open();
    let owner: ReturnType<typeof packagedWriter> | undefined;
    await until(() => { try { owner = packagedWriter(data, app); return true; } catch { return false; } }, 2 * minutes);
    await showMachines(page);
    await toggle().waitFor({ timeout });
    // A start has this long to clean up after a crash.
    await sleep(15_000);
    const left = [await toggle().isChecked() && "switch", runningMacHosts().some(host => host.writerBootId === owner!.bootId) && "host",
      connector(owner!.pid, engine) !== null && "connector", await login() && "login-item"].filter(Boolean).join("-and-") || "nothing";
    found.push(left);
    stage(`left-${n}-${left}`);
  }
  if (found.some(left => left !== "nothing")) throw new Error("Something stayed on after the kill");
}
