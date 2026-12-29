import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { windowsArg } from "../../../src/engine/host/service-definition";
import type { ServiceInventoryDeps } from "../../../src/engine/host/service-inventory";
import { serviceAwareUpdate as update, UpdateRefused, type ServiceUpdateDeps } from "../internal-service-update";

// On Windows the same computer has Windows' paths and tasks. What it says is compared without the difference.
const windows = process.platform === "win32";
const at = (path: string) => windows ? resolve(path) : path;
const said = (text: string) => windows ? text.replace(/[A-Z]:\\/g, "/").replaceAll("\\", "/") : text;
const root = at("/opt/zeros");
type Service = [label: string, launcher: string, ...args: string[]];
function listed(services: Service[]): ServiceInventoryDeps {
  if (windows) return { platform: "win32", run: () => ({ status: 0, stdout: services.map(([label, launcher, ...args]) =>
    [label, windowsArg(at("/opt/zeros/zeros-start.exe")), ["--no-global-search-paths", at(launcher), ...args, "--detached"].map(windowsArg).join(" ")].join("\t")).join("\r\n") }) };
  const units = new Map(services.map(([label, ...args]) => [`${label}.service`,
    `[Service]\nExecStart=${["/usr/bin/node", "--no-global-search-paths", ...args].map(arg => `"${arg}"`).join(" ")}\n`]));
  return { platform: "linux", home: "/home/u", readDir: () => [...units.keys()], readFile: file => units.get(file.split("/").pop()!)! };
}
const serviceAwareUpdate = (...args: Parameters<typeof update>) => {
  try { return update(...args); } catch (error) {
    if (error instanceof Error) error.message = said(error.message);
    throw error;
  }
};

/** Three host services: two from this installation (one running), one from another. */
function machine(options: {
  serves?: (profile: string, version: number) => boolean; stopFails?: boolean; removeFails?: boolean;
  /** The version whose first start migrates a profile, leaving a pre-migration backup as host-db does. */
  migratesOn?: number;
} = {}) {
  const host = (name: string, launcher = "/opt/zeros/zeros.cjs"): Service => [`build.zeros.host.${name}`, launcher, "host", "service", "run", "--profile", at(`/srv/${name}`)];
  const running = new Set(["/srv/a", "/srv/c"]);
  let version = 1;
  const calls: string[] = [], log: string[] = [];
  const data = new Map<string, string[]>([["/srv/a/data", ["zeros.db", "host.db"]], ["/srv/b/data", []], ["/srv/c/data", []]]);
  const deps: ServiceUpdateDeps = {
    inventory: listed([host("a"), host("b"), host("c", "/elsewhere/zeros.cjs")]),
    readDir: dir => data.get(said(dir)) ?? [],
    healthMs: 0, pause: () => {}, log: line => log.push(said(line)),
    restoreDatabases: (folder, copies) => {
      const dir = said(folder);
      calls.push(`restore ${dir} ${copies.join(" ")}`);
      data.set(dir, data.get(dir)!.filter(name => !copies.includes(name)));
    },
    cli: args => {
      const profile = said(args.at(-1)!);
      calls.push(said(args.join(" ")));
      if (args[1] === "service" && args[2] === "status") return { status: 0, output: running.has(profile) ? "Host service: enabled, running (supervisor process 9)." : "Host service: enabled, not running." };
      if (args[1] === "service" && args[2] === "stop") {
        if (options.stopFails) return { status: 1, output: "" };
        running.delete(profile);
        return { status: 0, output: "" };
      }
      if (args[1] === "service" && args[2] === "start") {
        running.add(profile);
        if (version === options.migratesOn) data.get(profile + "/data")!.push("host.db.pre-migration-v14-20261219T000000Z.bak");
        return { status: 0, output: "" };
      }
      if (args[1] === "status") return { status: running.has(profile) && (options.serves?.(profile, version) ?? true) ? 0 : 3, output: "" };
      return { status: 2, output: "" };
    },
  };
  const publish = () => ({ version: ++version, reject: () => {
    if (options.removeFails) throw new Error("busy");
    calls.push("reject " + version);
    version--;
  } });
  return { deps, calls, log, running, publish, version: () => version };
}

describe("updating with host services", () => {
  it("defers publication when the installed launcher cannot identify service state", () => {
    const m = machine();
    m.deps.cli = () => ({ status: null, output: "" });
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/service status/);
    expect(m.version()).toBe(1);
  });

  it("reconciles a lost stop reply before deciding which services to restore", () => {
    const m = machine();
    const cli = m.deps.cli!;
    m.deps.cli = args => {
      const result = cli(args);
      return args[2] === "stop" ? { status: null, output: "" } : result;
    };
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/did not stop|unconfirmed/);
    expect(m.running.has("/srv/a")).toBe(true);
    expect(m.version()).toBe(1);
  });

  it("never starts a service when publication failed after the build became visible", () => {
    const m = machine();
    expect(() => serviceAwareUpdate(root, () => {
      m.publish();
      throw new UpdateRefused("Publication unconfirmed", 8);
    }, m.deps)).toThrow(/Publication unconfirmed/);
    expect(m.running.has("/srv/a")).toBe(false);
    expect(m.calls.some(call => call.includes("service start"))).toBe(false);
  });

  it("defers the update when the host has active work or cannot check for it", () => {
    const m = machine();
    const cli = m.deps.cli!;
    m.deps.cli = args => args.includes("--if-idle") ? { status: 1, output: "host busy" } : cli(args);
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/did not stop, so nothing was updated\. Try again once no chat, terminal or sign-in runs there\.$/);
    expect(m.log.at(-1)).toMatch(/did not stop:\n {2}host busy$/);
    expect(m.version()).toBe(1);
    expect(m.running.has("/srv/a")).toBe(true);
  });

  it("keeps a host running when its migration evidence cannot be read before an update", () => {
    const m = machine();
    m.deps.readDir = () => { throw new Error("EACCES"); };
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/profile/);
    expect(m.version()).toBe(1);
    expect(m.running.has("/srv/a")).toBe(true);
    expect(m.calls.some(command => command.includes("service stop"))).toBe(false);
  });

  it("does not start a service on an empty mount after publication", () => {
    const m = machine();
    m.deps.readDir = () => m.version() === 1 ? ["host.db", "zeros.db"] : [];
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow();
    expect(m.calls.slice(0, m.calls.indexOf("reject 2"))).not.toContain("host service start --profile /srv/a");
    expect(m.version()).toBe(1);
  });

  it.each(["unreadable", "unmounted", "lost-backup"])("never opens a possibly migrated profile on rollback when %s", failure => {
    const m = machine({ serves: (_, version) => version === 1, migratesOn: 2 });
    let checked = false;
    m.deps.readDir = () => {
      if (!checked) {
        checked = true;
        return ["host.db", "zeros.db", "host.db.pre-migration-v13-20261219T000000Z.bak"];
      }
      if (failure === "unreadable") throw new Error("EACCES");
      return failure === "unmounted" ? [] : ["host.db", "zeros.db"];
    };
    let refused: unknown;
    try { serviceAwareUpdate(root, m.publish, m.deps); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(UpdateRefused);
    expect(refused).toMatchObject({ exit: 8, message: expect.stringMatching(/profile.*verif/) });
    expect(m.running.has("/srv/a")).toBe(false);
    expect(m.calls.slice(m.calls.indexOf("reject 2"))).toEqual(["reject 2"]);
  });

  it("says to a host that nobody asked for the update, and never when it ends one that keeps failing", () => {
    const m = machine();
    expect(serviceAwareUpdate(root, m.publish, { ...m.deps, byItself: true })).toBe(2);
    expect(m.calls.filter(call => call.includes("service stop"))).toEqual(["host service stop --if-idle --by-itself --profile /srv/a"]);
  });

  it("stops only the running services of this installation, updates, and starts them again on the new version", () => {
    const m = machine();
    expect(serviceAwareUpdate(root, m.publish, m.deps)).toBe(2);
    expect(m.calls.filter(call => !call.includes("service status"))).toEqual([
      "host service stop --if-idle --profile /srv/a", "host service start --profile /srv/a", "host status --profile /srv/a"]);
    expect(m.log).toEqual(["Stopped the host service for /srv/a.", "Started the host service for /srv/a on version 2."]);
    expect([...m.running].sort()).toEqual(["/srv/a", "/srv/c"]);
  });

  it("removes a version that does not serve and starts the services again on the previous one", () => {
    const m = machine({ serves: (_, version) => version === 1 });
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(new UpdateRefused(
      "Version 2 did not serve for the host service for /srv/a, so it was removed and the services run the previous version again. " +
      "A later update skips version 2 unless it is given --retry."));
    // The previous version must serve as well before the run reports it.
    expect(m.calls.slice(-6)).toEqual(["host status --profile /srv/a", "host service status --profile /srv/a", "host service stop --profile /srv/a",
      "reject 2", "host service start --profile /srv/a", "host status --profile /srv/a"]);
    expect(m.version()).toBe(1);
    expect(m.running.has("/srv/a")).toBe(true);
  });

  it("leaves the services stopped when the failed version cannot be removed, since they would run it", () => {
    const m = machine({ serves: () => false, removeFails: true });
    let refused: unknown;
    try { serviceAwareUpdate(root, m.publish, m.deps); } catch (error) { refused = error; }
    expect(refused).toBeInstanceOf(UpdateRefused);
    expect((refused as UpdateRefused).exit).toBe(8);
    expect((refused as UpdateRefused).message).toMatch(/^Version 2 did not serve for the host service for \/srv\/a and could not be removed\. The services stay stopped .*zeros\.cjs update --roll-back, then start each again: zeros host service start --profile \/srv\/a\.$/);
    expect(m.calls.at(-1)).toBe("host service stop --profile /srv/a");
    expect(m.running.has("/srv/a")).toBe(false);
  });

  it("updates nothing when a service does not stop, and restarts what it stopped when publishing fails", () => {
    const m = machine({ stopFails: true });
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/did not stop, so nothing was updated/);
    expect(m.version()).toBe(1);
    const n = machine();
    expect(() => serviceAwareUpdate(root, () => { throw new Error("bad package"); }, n.deps)).toThrow("bad package");
    expect(n.calls.at(-1)).toBe("host service start --profile /srv/a");
    expect(n.running.has("/srv/a")).toBe(true);
  });

  it("goes back from a version whose host keeps failing and can't say that it is idle", () => {
    const m = machine({ serves: (_, version) => version === 1 }), cli = m.deps.cli!;
    m.deps.cli = args => args.includes("--if-idle") && m.version() === 2 ? { status: 1, output: "Update deferred." } : cli(args);
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/run the previous version again/);
    expect([m.version(), m.running.has("/srv/a")]).toEqual([1, true]);
  });

  it("puts the data back that the new version migrated, before the previous version starts", () => {
    const m = machine({ serves: (_, version) => version === 1, migratesOn: 2 });
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(/run the previous version again/);
    expect(m.calls.slice(m.calls.indexOf("reject 2"), -1)).toEqual(["reject 2", "restore /srv/a/data host.db.pre-migration-v14-20261219T000000Z.bak", "host service start --profile /srv/a"]);
    expect(m.running.has("/srv/a")).toBe(true);
  });

  it("starts nothing on data it could not put back, and names the copy", () => {
    const m = machine({ serves: (_, version) => version === 1, migratesOn: 2 });
    m.deps.restoreDatabases = () => { throw new Error("no space"); };
    let refused: unknown;
    try { serviceAwareUpdate(root, m.publish, m.deps); } catch (error) { refused = error; }
    expect(refused).toMatchObject({ exit: 8, message: expect.stringMatching(/\/srv\/a stays stopped.*\/srv\/a\/data\/host\.db\.pre-migration-v14-20261219T000000Z\.bak/s) });
    expect(m.calls.slice(m.calls.indexOf("reject 2"))).toEqual(["reject 2"]);
    expect(m.running.has("/srv/a")).toBe(false);
  });

  it("checks that the previous version serves again, and stops and names any that does not", () => {
    const m = machine({ serves: () => false });
    let refused: unknown;
    try { serviceAwareUpdate(root, m.publish, m.deps); } catch (error) { refused = error; }
    expect((refused as UpdateRefused).exit).toBe(8);
    expect((refused as UpdateRefused).message).toMatch(/host service for \/srv\/a did not serve on the previous version either.*zeros host service start --profile \/srv\/a/s);
    expect(m.calls.slice(-4)).toEqual(["host service start --profile /srv/a", "host status --profile /srv/a",
      "host service status --profile /srv/a", "host service stop --profile /srv/a"]);
    expect(m.running.has("/srv/a")).toBe(false);
  });

  it("prints what a service that did not start or serve said, so a refused update shows why", () => {
    const m = machine({ serves: (_, version) => version === 1 });
    const cli = m.deps.cli!;
    let starts = 0;
    m.deps.cli = args => args[2] === "start" && ++starts === 1
      ? { status: 1, output: Array.from({ length: 20 }, (_, i) => "line " + i).join("\n") + "\nThe service could not be started. Check host service status.\n" }
      : cli(args);
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(UpdateRefused);
    expect(m.log[1]).toMatch(/^The host service for \/srv\/a did not start \(exit 1\):\n {2}line 9\n/);
    expect(m.log[1]).toMatch(/line 19\n {2}The service could not be started\. Check host service status\.$/);
    expect(m.log[1]).not.toMatch(/line 8\b/);
    const slow = machine({ serves: (_, version) => version === 1 });
    expect(() => serviceAwareUpdate(root, slow.publish, slow.deps)).toThrow(UpdateRefused);
    expect(slow.log[1]).toBe("The host service for /srv/a did not serve within 0 s; host status said:\n  Host service: enabled, running (supervisor process 9).");
  });

  it("holds the update lock for the whole run, and refuses a second update before stopping anything", () => {
    const m = machine();
    const held: string[] = [];
    expect(serviceAwareUpdate(root, m.publish, { ...m.deps, lock: () => {
      held.push("lock");
      return () => held.push("release after " + m.calls.at(-1));
    } })).toBe(2);
    expect(held).toEqual(["lock", "release after host status --profile /srv/a"]);
    const busy = machine();
    expect(() => serviceAwareUpdate(root, busy.publish, { ...busy.deps, lock: () => { throw new UpdateRefused("Another update is running."); } }))
      .toThrow("Another update is running.");
    expect(busy.calls).toEqual([]);
    const failing = machine({ stopFails: true });
    let released = false;
    expect(() => serviceAwareUpdate(root, failing.publish, { ...failing.deps, lock: () => () => { released = true; } })).toThrow(UpdateRefused);
    expect(released).toBe(true);
  });
});

describe("updating with Cloud mirror services", () => {
  const label = "build.zeros.mirror." + "a".repeat(32), other = "build.zeros.mirror." + "b".repeat(32);
  const mirror = (name: string): Service => [name, "/opt/zeros/zeros.cjs", "mirror", "service", "run", "--label", name];
  function mirrors(says: Record<string, string>) {
    const running = new Set([label, other]), calls: string[] = [], log: string[] = [];
    const deps: ServiceUpdateDeps = {
      inventory: listed([mirror(label), mirror(other)]),
      readDir: () => [], healthMs: 0, pause: () => {}, log: line => log.push(line),
      cli: args => {
        calls.push(args.join(" "));
        const name = args[4]!;
        if (args.at(-1) === "--serving") return says[name] ? { status: 0, output: says[name] + "\n" } : { status: 3, output: "The mirror restarted while it was checked.\n" };
        if (args[2] === "status") return { status: 3, output: running.has(name) ? "Mirror service: enabled, running (supervisor process 9), not connected." : "Mirror service: enabled, not running, not connected." };
        if (args[2] === "stop") running.delete(name);
        if (args[2] === "start") running.add(name);
        return { status: 0, output: "" };
      },
    };
    let version = 1;
    const publish = () => ({ version: ++version, reject: () => { calls.push("reject " + version); version--; } });
    return { deps, calls, log, publish };
  }

  it("restarts them by label and says which signal showed each serves again", () => {
    const m = mirrors({ [label]: "connected", [other]: "running, not yet connected: the workspace may be stopped or offline" });
    expect(serviceAwareUpdate(root, m.publish, m.deps)).toBe(2);
    expect(m.calls).toContain(`mirror service status --label ${label} --serving`);
    expect(m.calls).toContain(`mirror service start --label ${other}`);
    expect(m.log.slice(-2)).toEqual([
      `Started the Cloud mirror service for ${label} on version 2: connected.`,
      `Started the Cloud mirror service for ${other} on version 2: running, not yet connected: the workspace may be stopped or offline.`]);
  });

  it("rolls back when a mirror keeps restarting", () => {
    const m = mirrors({ [label]: "connected" });
    expect(() => serviceAwareUpdate(root, m.publish, m.deps)).toThrow(
      `Version 2 did not serve for the Cloud mirror service for ${other}, so it was removed`);
    expect(m.calls).toContain("reject 2");
    const report = m.log.find(line => line.startsWith(`The Cloud mirror service for ${other} did not serve within 0 s; mirror service said:\n`));
    expect(report).toContain("  The mirror restarted while it was checked.\n");
    expect(report).toContain("running (supervisor process 9), not connected.");
  });
});

it.each([true, false])("restarts only the previously running service after an installation file exchange (serves %s)", serves => {
  const m = machine({ serves: () => serves });
  const folder = mkdtempSync(resolve(tmpdir(), "exchange-services-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const inventory = listed([["build.zeros.host.a", resolve(folder, "zeros.cjs"), "host", "service", "run", "--profile", at("/srv/a")]]);
  const run = () => serviceAwareUpdate(folder, m.publish, { ...m.deps, inventory, installationFiles: true, byItself: true });
  if (serves) expect(run()).toBe(2);
  else expect(run).toThrow(/Check service status/);
  expect(m.calls.filter(call => call.includes("service stop"))).toEqual(["host service stop --if-idle --by-itself --profile /srv/a"]);
  expect(m.calls.filter(call => call.includes("service start"))).toEqual(["host service start --profile /srv/a"]);
  expect(m.version()).toBe(2);
});

it.skipIf(windows)("runs service commands from the installed Node path even after the waiting file is gone", () => {
  const folder = mkdtempSync(resolve(tmpdir(), "exchange-services-"));
  try {
    const runtime = resolve(folder, "node"), log = resolve(folder, "commands");
    const write = (tag: string) => writeFileSync(runtime, `#!/bin/sh
echo "${tag} $*" >> "${log}"
case "$*" in
  *"service status"*) echo "Host service: enabled, running (supervisor process 9)." ;;
esac
`, { mode: 0o700 });
    write("old");
    const m = machine();
    const deps = { ...m.deps, installationFiles: true, inventory: listed([["build.zeros.host.a", resolve(folder, "zeros.cjs"), "host", "service", "run", "--profile", "/srv/a"]]) };
    delete deps.cli;
    expect(serviceAwareUpdate(folder, () => { write("new"); return m.publish(); }, deps)).toBe(2);
    expect(readFileSync(log, "utf8")).toMatch(/old .*service stop.*\nnew .*service start/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
