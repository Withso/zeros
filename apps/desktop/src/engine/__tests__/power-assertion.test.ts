import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function desktop(dir: string) {
  const bus = path.join(dir, "bus"), helper = path.join(dir, "gnome"), busctl = path.join(dir, "busctl");
  const log = path.join(dir, "calls"), probes = path.join(dir, "probes");
  writeFileSync(busctl, `#!/bin/sh
trap '' TERM
echo "$*" >> '${probes}'
while test -e '${dir}/wait'; do sleep 0.01; done
test -s '${bus}' || exit 1
cat '${bus}'
touch '${dir}/answered'
`);
  writeFileSync(helper, `#!/bin/sh
echo "$PATH|$DBUS_SESSION_BUS_ADDRESS|$DISPLAY|$HOME|$*" >> '${log}'
echo $$ > '${dir}/held-'$$
cat
rm '${dir}/held-'$$
`);
  for (const file of [helper, busctl]) chmodSync(file, 0o700);
  const lines = (file: string) => existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : [];
  return {
    gnome: { bus, helper, busctl },
    owner: (name: string) => writeFileSync(bus, name && `s "${name}"\n`),
    count: () => readdirSync(dir).filter(name => name.startsWith("held-")).length,
    calls: () => lines(log), probes: () => lines(probes),
  };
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
    const power = holdPower(log, { platform: "linux", inhibitor: fake.file, gnome: desktop(folder()).gnome, supplies: root, pollMs: 10 });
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
    const power = holdPower(log, { platform: "linux", inhibitor: partly.file, gnome: desktop(folder()).gnome, supplies: supplies(dir, PLUGGED), pollMs: 10 });
    await vi.waitFor(() => expect(partly.held()).toBe(true));
    expect(partly.asked()).toEqual(["--what=sleep:idle", "--what=idle"]);
    power.release();
    expect(log).not.toHaveBeenCalled();

    for (const file of [inhibitor(folder(), "all").file, path.join(dir, "missing")]) {
      const refused = holdPower(log, { platform: "linux", inhibitor: file, gnome: desktop(folder()).gnome, supplies: supplies(dir, PLUGGED), pollMs: 10 });
      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(log).toHaveBeenCalledTimes(1);
      refused.release();
      log.mockClear();
    }
  });

  it("follows GNOME on its user's bus across login and replacement, on AC only", async () => {
    const fake = inhibitor(folder()), session = desktop(folder()), log = vi.fn();
    const root = supplies(folder(), PLUGGED), { gnome } = session;
    const power = holdPower(log, { platform: "linux", inhibitor: fake.file, gnome, supplies: root, pollMs: 20 });
    onTestFinished(() => power.release());
    await vi.waitFor(() => expect(fake.held()).toBe(true));
    expect(session.probes()).toEqual([]);
    session.owner("");
    await vi.waitFor(() => expect(session.probes().length).toBeGreaterThan(1));
    expect(session.probes()[0]).toContain("GetNameOwner s org.gnome.SessionManager");
    expect(session.calls()).toEqual([]);
    session.owner(":1.2");
    await vi.waitFor(() => expect(session.count()).toBe(1));
    expect(session.calls()).toEqual([
      `/usr/bin:/bin|unix:path=${gnome.bus}|||--app-id Zeros --reason Serving this computer's projects --inhibit suspend /usr/bin/cat`,
    ]);
    session.owner(":1.3");
    await vi.waitFor(() => {
      expect(session.calls()).toHaveLength(2);
      expect(session.count()).toBe(1);
    });
    session.owner("");
    await vi.waitFor(() => expect(session.count()).toBe(0));
    expect(fake.held()).toBe(true);
    session.owner(":1.4");
    await vi.waitFor(() => expect(session.count()).toBe(1));
    supplies(path.dirname(root), UNPLUGGED);
    await vi.waitFor(() => expect([session.count(), fake.held()]).toEqual([0, false]));
    supplies(path.dirname(root), PLUGGED);
    await vi.waitFor(() => expect(session.count()).toBe(1));
    power.release();
    await vi.waitFor(() => expect([session.count(), fake.held()]).toEqual([0, false]));
    expect(session.calls()).toHaveLength(4);
    expect(log).not.toHaveBeenCalled();
  });

  it.each(["release", "battery"])("ignores a GNOME owner returned after %s", async reason => {
    const fake = inhibitor(folder()), dir = folder(), session = desktop(dir);
    const wait = path.join(dir, "wait"), root = supplies(folder(), PLUGGED);
    writeFileSync(wait, "");
    session.owner(":1.2");
    const power = holdPower(vi.fn(), { platform: "linux", inhibitor: fake.file, gnome: session.gnome, supplies: root, pollMs: 20 });
    onTestFinished(() => power.release());
    await vi.waitFor(() => expect(session.probes()).toHaveLength(1));
    if (reason === "release") power.release();
    else supplies(path.dirname(root), UNPLUGGED);
    await vi.waitFor(() => expect(fake.held()).toBe(false));
    rmSync(wait);
    await vi.waitFor(() => expect(existsSync(path.join(dir, "answered"))).toBe(true));
    expect(session.calls()).toEqual([]);
  });

  it("keeps logind alone when the GNOME helper is absent", async () => {
    const fake = inhibitor(folder()), session = desktop(folder()), log = vi.fn();
    session.owner(":1.2");
    rmSync(session.gnome.helper);
    const power = holdPower(log, { platform: "linux", inhibitor: fake.file, gnome: session.gnome, supplies: supplies(folder(), PLUGGED), pollMs: 10 });
    onTestFinished(() => power.release());
    await vi.waitFor(() => expect(fake.held()).toBe(true));
    expect(session.probes()).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it("ends with a killed process, and never keeps one running", async () => {
    const dir = folder(), fake = inhibitor(dir), root = supplies(dir, PLUGGED);
    const session = desktop(folder()), script = path.join(dir, "child.ts");
    session.owner(":1.2");
    const child = (after: string) => {
      writeFileSync(script, `
        import { holdPower } from ${JSON.stringify(path.join(__dirname, "../power-assertion.ts"))};
        holdPower(console.error, { platform: "linux", inhibitor: ${JSON.stringify(fake.file)}, gnome: ${JSON.stringify(session.gnome)}, supplies: ${JSON.stringify(root)} });
        ${after}`);
      return spawn(process.execPath, ["--import", "tsx", script], { stdio: "inherit" });
    };
    const serving = child("setInterval(() => {}, 1000);");
    onTestFinished(() => { if (!serving.killed) serving.kill("SIGKILL"); });
    await vi.waitFor(() => expect([fake.held(), session.count()]).toEqual([true, 1]), 10_000);
    const helper = Number(readFileSync(path.join(dir, "held"), "utf8"));
    serving.kill("SIGKILL");
    await vi.waitFor(() => expect(fake.held() || session.count() > 0 || pidAlive(helper)).toBe(false), 5000);
    expect(await once(child(""), "exit")).toEqual([0, null]);
    await vi.waitFor(() => expect(fake.held()).toBe(false), 5000);
  }, 30_000);
});

it("logs and continues where the platform has no assertion", () => {
  const log = vi.fn();
  holdPower(log, { platform: "freebsd" }).release();
  expect(log).toHaveBeenCalledOnce();
});
