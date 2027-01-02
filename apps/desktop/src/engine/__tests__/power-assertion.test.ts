import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { pidAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import { holdPower, onExternalPower } from "../power-assertion";

vi.mock("node:child_process", { spy: true });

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
echo "$1 $2" >> '${log}'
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
    expect(new Set(fake.asked())).toEqual(new Set(["--what=sleep --mode=block"]));
  });

  function retries(dir: string, file: string, pollMs?: number) {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    vi.mocked(spawn).mockClear();
    const log = vi.fn();
    const power = holdPower(log, { platform: "linux", inhibitor: file, pollMs, gnome: desktop(folder()).gnome, supplies: supplies(dir, PLUGGED) });
    onTestFinished(() => { power.release(); vi.useRealTimers(); });
    const poll = (times = 1) => vi.advanceTimersByTime(30_000 * times);
    const last = () => vi.mocked(spawn).mock.results.at(-1)!.value;
    return { power, log, poll, last };
  }

  it("retries sleep at every power check and warns once across failures and recoveries", async () => {
    const dir = folder(), fake = inhibitor(dir, "all");
    const { power, log, poll, last } = retries(dir, fake.file);
    for (let i = 1; i <= 6; i++) {
      expect(spawn).toHaveBeenCalledTimes(i);
      await once(last(), "close");
      if (i === 6) inhibitor(dir);
      poll();
    }
    await once(last().stdout, "data");
    poll(3);
    expect(fake.asked()).toEqual(Array(7).fill("--what=sleep --mode=block"));
    // Losing a confirmed hold also retries without another warning.
    const closed = once(last(), "close");
    last().stdin.end();
    await closed;
    poll();
    await once(last().stdout, "data");
    poll();
    power.release();
    await once(last(), "close");
    poll(20);
    expect(spawn).toHaveBeenCalledTimes(8);
    expect(log.mock.calls).toEqual([["Zeros can't keep this computer awake. While it sleeps, you can't reach it."]]);
  });

  it.each(["timeout", "battery", "release"])("kills an unconfirmed helper on %s", async reason => {
    const dir = folder(), file = path.join(dir, "hung");
    writeFileSync(file, "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 });
    const { log, poll, last, power } = retries(dir, file, reason === "battery" ? 5_000 : undefined);
    const child = last(), closed = once(child, "close");
    onTestFinished(() => { if (!child.killed) child.kill("SIGKILL"); });
    await once(child, "spawn");
    vi.advanceTimersByTime(reason === "battery" ? 4_999 : 9_999);
    expect(child.killed).toBe(false);
    if (reason === "release") power.release();
    else if (reason === "battery") {
      supplies(dir, UNPLUGGED);
      // Start another poll before the ten-second deadline.
      vi.advanceTimersByTime(1);
    } else vi.advanceTimersByTime(1);
    expect(child.killed).toBe(true);
    expect(await closed).toEqual([null, "SIGKILL"]);
    expect(log).toHaveBeenCalledTimes(reason === "timeout" ? 1 : 0);
    poll();
    expect(spawn).toHaveBeenCalledTimes(reason === "timeout" ? 2 : 1);
  });

  it.each(["missing", "throw"])("recovers when the helper could not start (%s)", async failure => {
    const dir = folder();
    if (failure === "throw") vi.mocked(spawn).mockImplementationOnce(() => { throw new Error("failed to spawn"); });
    const { log, poll, last } = retries(dir, path.join(dir, "inhibit"));
    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    inhibitor(dir);
    poll();
    expect(spawn).toHaveBeenCalledTimes(2);
    await once(last().stdout, "data");
    poll();
    expect(log).toHaveBeenCalledTimes(1);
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
    const dir = folder(), session = desktop(dir), file = path.join(dir, "inhibit");
    // Force release during startup. A killed helper cannot clean up a marker.
    writeFileSync(file, "#!/bin/sh\nexec sleep 60\n", { mode: 0o700 });
    const wait = path.join(dir, "wait"), root = supplies(folder(), PLUGGED);
    writeFileSync(wait, "");
    session.owner(":1.2");
    const power = holdPower(vi.fn(), { platform: "linux", inhibitor: file, gnome: session.gnome, supplies: root, pollMs: 20 });
    onTestFinished(() => power.release());
    const helper = vi.mocked(spawn).mock.results.at(-1)!.value.pid!;
    await vi.waitFor(() => expect(session.probes()).toHaveLength(1));
    expect(pidAlive(helper)).toBe(true);
    if (reason === "release") power.release();
    else supplies(path.dirname(root), UNPLUGGED);
    await vi.waitFor(() => expect(pidAlive(helper)).toBe(false));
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
