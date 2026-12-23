// What keeps a Mac awake, read from macOS itself: only Remote access while it is on. No agent works here, and no Relay is needed.
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "@playwright/test";
import { showMachines } from "./installed-own-mac";
import { exact, until } from "./own-mac-proof";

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
