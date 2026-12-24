import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

const system = (command, args) => execFileSync(command, args, {
  encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"],
});

// Never collect argv, environment or window titles.
function processes() {
  return system("/bin/ps", ["-axo", "pid=,ppid=,rss=,pcpu=,comm="]).trim().split("\n").map(line => {
    const [pid, parent, rss, cpu, ...words] = line.trim().split(/\s+/);
    return { pid: +pid, parent: +parent, rss: +rss, cpu: +cpu, name: words.join(" ").split("/").pop() };
  });
}

export function tree(rows, roots) {
  const ids = new Set(roots);
  for (let previous = -1; previous !== ids.size;) {
    previous = ids.size;
    for (const row of rows) if (ids.has(row.parent)) ids.add(row.pid);
  }
  return rows.filter(row => ids.has(row.pid));
}

export function power() {
  const ac = system("/usr/bin/pmset", ["-g", "batt"]).includes("'AC Power'");
  const settings = system("/usr/bin/pmset", ["-g"]);
  const mode = Number(/\b(?:lowpowermode|powermode)\s+(\d+)/.exec(settings)?.[1] ?? 0);
  if (!ac || mode !== 0) throw new Error("Use AC and normal power");
  return { ac, mode };
}

export function otherApps(appPid = 0) {
  const query = `
    ObjC.import('AppKit');
    const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
    let count = 0;
    for (let i = 0; i < apps.count; ++i) {
      const app = apps.objectAtIndex(i);
      if (app.activationPolicy !== 0 || app.processIdentifier === ${appPid}) continue;
      if (!['com.apple.finder','com.apple.Terminal','com.googlecode.iterm2'].includes(ObjC.unwrap(app.bundleIdentifier))) count++;
    }
    String(count);`;
  if (system("/usr/bin/osascript", ["-l", "JavaScript", "-e", query]).trim() !== "0")
    throw new Error("Other applications are open");
}

export async function quiet(signal) {
  otherApps();
  for (let i = 0, quiet = 0; i < 90; i++) {
    await wait(2000, null, { signal });
    const rows = processes();
    if (rows.some(p => /^(Zeros( |$)|zeros-engine|Electron( |$))/.test(p.name))) throw new Error("Other Zeros process");
    // macOS ps expresses CPU in units of one core. Ignore the sampling tools.
    const busy = rows.filter(p => p.pid !== process.pid && !["ps", "kernel_task", "WindowServer"].includes(p.name))
      .some(p => p.cpu >= 10);
    quiet = busy ? 0 : quiet + 1;
    if (quiet === 3) return;
  }
  throw new Error("Background activity");
}

export function engine(data, independent) {
  const dir = join(data, "engines");
  const manifests = readdirSync(dir).map(key => join(dir, key, "engine.json")).filter(file => existsSync(file));
  if (manifests.length !== 1) throw new Error("Expected one Local engine");
  const { pid } = JSON.parse(readFileSync(manifests[0], "utf8"));
  if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error("Missing engine");
  const file = join(data, "engine-owner.lock");
  if (independent || existsSync(file)) {
    const owner = JSON.parse(readFileSync(file, "utf8"));
    if (owner.pid !== pid || owner.mode !== (independent ? "service" : "sidecar")) throw new Error("Wrong engine mode");
  }
  return pid;
}

export function memory(appPid, enginePid) {
  const rows = processes();
  const owned = tree(rows, [appPid, enginePid]);
  if (![appPid, enginePid].every(pid => owned.some(row => row.pid === pid && row.rss > 0)))
    throw new Error("Process exited");
  const total = owned.reduce((sum, row) => sum + row.rss, 0);
  return { idleMiB: total / 1024, processes: owned.length };
}

// Only this disposable profile can have created this random Keychain account.
export function removeAttachment(data) {
  const file = join(data, "engine-service", "desktop.key");
  if (!existsSync(file)) return;
  const { kind, account } = JSON.parse(readFileSync(file, "utf8"));
  if (kind !== "keychain" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(account))
    throw new Error("Unexpected attachment record");
  execFileSync("/usr/bin/security", ["delete-generic-password", "-a", account, "-s", "build.zeros.engine-service"],
    { stdio: "ignore", timeout: 15_000 });
}
