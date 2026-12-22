import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { pidAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import { holdPower, onExternalPower } from "../power-assertion";

function folder() {
  const dir = mkdtempSync(path.join(tmpdir(), "zeros-power-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function supplies(dir: string, entries: Record<string, Record<string, string>>) {
  const root = path.join(dir, "supplies");
  rmSync(root, { recursive: true, force: true });
  for (const [name, fields] of Object.entries(entries)) {
    mkdirSync(path.join(root, name), { recursive: true });
    for (const [field, value] of Object.entries(fields)) writeFileSync(path.join(root, name, field), value + "\n");
  }
  return root;
}
const PLUGGED = { AC: { type: "Mains", online: "1" }, BAT0: { type: "Battery", status: "Charging" } };
const UNPLUGGED = { AC: { type: "Mains", online: "0" }, BAT0: { type: "Battery", status: "Discharging" } };

/** systemd-inhibit's part of the contract: it runs the command and holds the lock until that ends. */
function inhibitor(dir: string, refuse = "") {
  const file = path.join(dir, "inhibit"), held = path.join(dir, "held"), log = path.join(dir, "log");
  writeFileSync(file, `#!/bin/sh
echo "$1" >> '${log}'
[ "$1" = "--what=${refuse}" ] || [ "${refuse}" = all ] && exit 1
while [ "\${1#--}" != "$1" ]; do shift; done
echo $$ > '${held}'
"$@"
rm '${held}'
`);
  chmodSync(file, 0o700);
  return { file, held: () => existsSync(held), asked: () => readFileSync(log, "utf8").trim().split("\n") };
}

describe("external power", () => {
  it.each([
    ["no battery", {}, true],
    ["plugged in", PLUGGED, true],
    ["on battery", UNPLUGGED, false],
    ["on USB-C power", { USB: { type: "USB", online: "1" }, BAT0: { type: "Battery", status: "Full" } }, true],
    ["draining while plugged in", { AC: { type: "Mains", online: "1" }, BAT0: { type: "Battery", status: "Discharging" } }, false],
    ["a mouse's battery only", { mouse: { type: "Battery", scope: "Device", status: "Discharging" } }, true],
    ["a battery and no charger entry", { BAT0: { type: "Battery", status: "Charging" } }, true],
  ])("%s", (_, entries, expected) => {
    const dir = folder();
    mkdirSync(path.join(dir, "supplies"));
    expect(onExternalPower(supplies(dir, entries as Record<string, Record<string, string>>))).toBe(expected);
  });
});

describe.skipIf(process.platform === "win32")("the Linux assertion", () => {
  it("is held only while plugged in, and until release", async () => {
    const dir = folder(), fake = inhibitor(dir), log = vi.fn();
    const root = supplies(dir, UNPLUGGED);
    const power = holdPower(log, { platform: "linux", inhibitor: fake.file, supplies: root, pollMs: 10 });
    onTestFinished(() => power.release());
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(fake.held()).toBe(false);
    supplies(dir, PLUGGED);
    await vi.waitFor(() => expect(fake.held()).toBe(true));
    supplies(dir, UNPLUGGED);
    await vi.waitFor(() => expect(fake.held()).toBe(false));
    supplies(dir, PLUGGED);
    await vi.waitFor(() => expect(fake.held()).toBe(true));
    power.release();
    await vi.waitFor(() => expect(fake.held()).toBe(false));
    expect(log).not.toHaveBeenCalled();
    expect(new Set(fake.asked())).toEqual(new Set(["--what=sleep:idle"]));
  });

  it("blocks idle sleep where logind refuses more, and logs once when it refuses everything", async () => {
    const dir = folder(), log = vi.fn();
    const partly = inhibitor(dir, "sleep:idle");
    const power = holdPower(log, { platform: "linux", inhibitor: partly.file, supplies: supplies(dir, PLUGGED), pollMs: 10 });
    await vi.waitFor(() => expect(partly.held()).toBe(true));
    expect(partly.asked()).toEqual(["--what=sleep:idle", "--what=idle"]);
    power.release();
    expect(log).not.toHaveBeenCalled();

    for (const file of [inhibitor(folder(), "all").file, path.join(dir, "missing")]) {
      holdPower(log, { platform: "linux", inhibitor: file, supplies: supplies(dir, PLUGGED), pollMs: 10 });
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(log).toHaveBeenCalledTimes(1);
      log.mockClear();
    }
  });

  it("ends with a killed process, and never keeps one running", async () => {
    const dir = folder(), fake = inhibitor(dir), root = supplies(dir, PLUGGED);
    const script = path.join(dir, "child.ts");
    const child = (after: string) => {
      writeFileSync(script, `
        import { holdPower } from ${JSON.stringify(path.join(__dirname, "../power-assertion.ts"))};
        holdPower(console.error, { platform: "linux", inhibitor: ${JSON.stringify(fake.file)}, supplies: ${JSON.stringify(root)} });
        ${after}`);
      return spawn(process.execPath, ["--import", "tsx", script], { stdio: "inherit" });
    };
    const serving = child("setInterval(() => {}, 1000);");
    await vi.waitFor(() => expect(fake.held()).toBe(true), 10_000);
    const helper = Number(readFileSync(path.join(dir, "held"), "utf8"));
    serving.kill("SIGKILL");
    await vi.waitFor(() => expect(fake.held() || pidAlive(helper)).toBe(false), 5000);
    expect(await once(child(""), "exit")).toEqual([0, null]);
    await vi.waitFor(() => expect(fake.held()).toBe(false), 5000);
  }, 30_000);
});

it("logs and continues where the platform has no assertion", () => {
  const log = vi.fn();
  holdPower(log, { platform: "freebsd" }).release();
  expect(log).toHaveBeenCalledOnce();
});
