import { createInterface } from "node:readline";
import type { Duplex } from "node:stream";
import { INSIDE } from "../space/inside";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { posixOnly } from "./profile-fixtures";
import { discard, openSpace } from "../space/space";
import { notedSpaces } from "./space-fixture";
import { runInternalHost } from "../internal-launch";
import { readSpacesSetting, toolsProblem } from "../spaces-setting";

vi.mock("../space/watch", async original => ({ ...await original<typeof import("../space/watch")>(), free: () => freeBytes }));
let freeBytes = 50 * 2 ** 30;
afterEach(() => { freeBytes = 50 * 2 ** 30; vi.useRealTimers(); });
const folder = () => { const path = realpathSync(mkdtempSync(join(tmpdir(), "spaces-"))); onTestFinished(() => rmSync(path, { recursive: true, force: true })); return path; };
const made = () => { const root = folder(), checkout = folder(); return { root, checkout, ...notedSpaces(root, checkout) }; };
const settled = () => new Promise(done => setTimeout(done, 5));

posixOnly("opens one space for a person's terminal and scripts, and ends it with the last of them", async () => {
  const { host, checkout, log, jobs, terminal } = made(), { pty, seen } = terminal();
  await pty.ready;
  let out = "";
  const run = await host.command("blue-fox", "one", checkout, "npm start", text => { out += text; }, () => true);
  expect(log).toEqual(["opens blue-fox.one"]);
  const terminalArgv = jobs[0]!.argv;
  if (process.platform === "linux") {
    expect(terminalArgv.at(-1)).toBe("/bin/bash");
    expect(terminalArgv.join(" ")).toContain("/proc/self/oom_score_adj");
    const output = execFileSync(terminalArgv[0]!, terminalArgv.slice(1), { input: "cat /proc/self/oom_score_adj\n", encoding: "utf8" });
    expect(Number(output)).toBe(Math.max(800, Number(readFileSync("/proc/self/oom_score_adj", "utf8"))));
  } else expect(terminalArgv).toEqual(["/bin/bash"]);
  expect(jobs.map(job => [job.argv, job.options.size, job.options.whole])).toEqual([[terminalArgv, [80, 24], true], [["/bin/bash", "-c", "npm start"], undefined, true]]);
  expect(jobs[1]!.options.env).toEqual({ ZEROS_WORKSPACE_ID: "blue-fox", ZEROS_WORKTREE_PATH: "/workspace" });
  jobs[1]!.options.onData!(Buffer.from("ready\n"));
  jobs[1]!.exit(3);
  expect([await run.over, out]).toEqual([3, "ready\n"]);
  await settled();
  expect(host.active).toBe(true);
  pty.kill("SIGKILL");
  await settled();
  expect([seen.exits, host.active, log]).toEqual([1, false, ["opens blue-fox.one", "ends", "door closed"]]);
});

posixOnly("leads pages only into the space that is open, for the person it belongs to, and takes their way in with it", async () => {
  const root = folder(), checkout = folder(), ways: string[] = [];
  const { host, live, options, terminal, ended } = notedSpaces(root, checkout, { pages: async path => { ways.push(path); writeFileSync(path, ""); return { path, call: async () => "failed", close: () => { ways.push("closed"); } }; } });
  const { pty } = terminal(), openFor = (account = "one", native = "blue-fox") => host.openFor(native, account);
  expect([openFor(), host.active]).toEqual([null, true]);
  await pty.ready;
  expect(openFor()).toBe(live[0]);
  expect([openFor("two"), openFor("one", "red-fox"), options[0]!.pages!.path]).toEqual([null, null, ways[0]]);
  expect(existsSync(ways[0]!)).toBe(true);
  ended(live[0]!, "disk-full");
  // While it ends, nothing new goes in.
  expect(openFor()).toBeNull();
  await settled();
  expect([ways.slice(1), existsSync(ways[0]!), host.active]).toEqual([["closed"], false, false]);
});

posixOnly("ends one person's space before another person's opens in the same workspace", async () => {
  const { log, terminal } = made(), first = terminal("blue-fox", "one");
  await first.pty.ready;
  await terminal("blue-fox", "two").pty.ready;
  expect(log).toEqual(["opens blue-fox.one", "ends", "door closed", "opens blue-fox.two"].sort((a, b) => log.indexOf(a) - log.indexOf(b)));
  await vi.waitFor(() => expect(first.seen.exits).toBe(1));
  expect(first.seen.text).toBe("");
  expect(log.indexOf("ends")).toBeLessThan(log.indexOf("opens blue-fox.two"));
});

posixOnly("says in the terminal why a space was ended, and opens it again only when somebody asks", async () => {
  const { host, log, live, terminal, ended } = made(), { pty, seen } = terminal();
  await pty.ready;
  vi.useFakeTimers();
  // The kernel needs a while to take back what the space held. Nothing says that it ended before it has.
  const gone = live[0]!.end.bind(live[0]!);
  live[0]!.end = async () => { await gone(); await new Promise(done => setTimeout(done, 8_000)); return true; };
  ended(live[0]!, "disk-full");
  await vi.advanceTimersByTimeAsync(0);
  // Somebody opens the next one in these seconds, and it waits for this one to be gone.
  const soon = terminal();
  await vi.advanceTimersByTimeAsync(7_000);
  expect(seen.text).toBe("");
  expect(log.filter(line => line.startsWith("opens"))).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(9_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(seen.text).toContain("This space was ended. This computer's disk was nearly full, and this space had taken the most of it. Its files are still there.");
  expect(seen.exits).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(seen.exits).toBe(1);
  expect(log.filter(line => line.startsWith("opens"))).toHaveLength(2);
  vi.useRealTimers();
  await soon.pty.ready;
  soon.pty.kill("SIGKILL");
  await vi.waitFor(() => expect(host.active).toBe(false));
  await settled();
  expect(log.filter(line => line.startsWith("opens"))).toHaveLength(2);
  const next = terminal();
  await next.pty.ready;
  expect(log.filter(line => line.startsWith("opens"))).toHaveLength(3);
  // The kernel ended this one by itself.
  await live[2]!.end();
  await vi.waitFor(() => expect(next.seen.text).toContain("It may have used all the memory it gets."));
  next.pty.kill("SIGKILL");
});

posixOnly("ends the whole space when somebody in it keeps a program from being stopped", async () => {
  const { host, checkout, live, terminal } = made(), { pty, seen } = terminal();
  await pty.ready;
  // What ends a program inside is that person's own, and they made it stand still.
  const start = live[0]!.start.bind(live[0]!);
  live[0]!.start = (...asked) => ({ ...start(...asked), stop() {} });
  const run = await host.command("blue-fox", "one", checkout, "npm start", () => {}, () => true);
  vi.useFakeTimers();
  run.stop();
  await vi.advanceTimersByTimeAsync(29_000);
  run.stop();
  expect(host.active).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect([await run.over, host.active]).toEqual([null, false]);
  expect(seen.text).toContain("This space was ended. A program in it couldn't be stopped.");
  pty.kill("SIGKILL");
});

it.skipIf(process.platform !== "linux")("leaves nothing of a space that couldn't be prepared", async () => {
  const at = folder(), checkout = folder(), bwrap = join(at, "bwrap"), path = join(at, "group"), door = join(at, "door");
  mkdirSync(path);
  writeFileSync(door, "");
  // It names a process whose space can't be joined, and waits for a word that never comes.
  writeFileSync(bwrap, `#!/bin/bash\n[ "$1" = --help ] && exit\necho $$ > '${at}/pid'\necho '{"child-pid": 1}' >&5\nexec sleep 60\n`, { mode: 0o755 });
  await expect(openSpace({ bwrap, folder: join(at, "space"), checkout, group: { path, prefix: ["/usr/bin/env"] }, door })).rejects.toThrow();
  expect(existsSync("/proc/" + readFileSync(join(at, "pid"), "utf8").trim())).toBe(false);
});

posixOnly("says which name was refused, once, to everybody in the space", async () => {
  const { host, checkout, doors, terminal } = made(), { pty, seen } = terminal();
  await pty.ready;
  let out = "";
  await host.command("blue-fox", "one", checkout, "x", text => { out += text; }, () => true);
  for (let at = 0; at < 3; at++) doors[0]!.refused!("example.com", "example.com isn't allowed on this computer.");
  expect(seen.text.match(/example\.com isn't allowed/g)).toHaveLength(1);
  expect(out.match(/example\.com isn't allowed/g)).toHaveLength(1);
  expect(doors[0]!.names).toEqual(expect.arrayContaining(["registry.npmjs.org", "packages.example.com"]));
});

posixOnly("ends a space that asks for the internet without end", async () => {
  const { host, doors, terminal } = made(), { pty, seen } = terminal();
  await pty.ready;
  doors[0]!.tooMany!();
  await vi.waitFor(() => expect(seen.text).toContain("This space was ended. A program in it asked for the internet more than 500 times a second."));
  expect(host.active).toBe(false);
  pty.kill("SIGKILL");
});

posixOnly("leaves a folder of tools out once a file only this account may read lies in it, and says so", async () => {
  const good = folder(), bad = folder(), given: (readonly string[] | undefined)[] = [], root = folder(), checkout = folder();
  const { host, options } = notedSpaces(root, checkout, { setting: () => ({ names: [], tools: [good, bad, join(good, "gone")] }), refusesTools: async path => path === bad ? bad + "/auth.json is only for this account." : null });
  const pty = host.shell("blue-fox", "one")(checkout, { cols: 80, rows: 24 }, () => true), seen: string[] = [];
  pty.onData(text => seen.push(text));
  await pty.ready;
  given.push(options[0]!.tools);
  expect(given).toEqual([[good]]);
  expect(seen.join("")).toContain(`${bad} isn't in this space any more. Its administrator has to look at it.`);
  expect(seen.join("")).not.toContain("auth.json");
  pty.kill("SIGKILL");
});

posixOnly("opens nothing when the computer can't keep it apart, is nearly full or the person lost access meanwhile", async () => {
  const { host, log, terminal, setProblem } = made();
  setProblem({ state: "apparmor", text: "for the administrator only" });
  const refused = terminal();
  await refused.pty.ready;
  expect(refused.seen.text).toContain("Ask its administrator.");
  expect(refused.seen.text).not.toContain("for the administrator only");
  expect(host.state).toBe("apparmor");
  setProblem(null);
  const told = vi.fn();
  host.onState = told;
  expect([host.state, await host.look(), host.state]).toEqual(["apparmor", "ready", "ready"]);
  expect(told).toHaveBeenCalledTimes(1);
  freeBytes = 9 * 2 ** 30;
  const full = terminal();
  await full.pty.ready;
  expect(full.seen.text).toContain("less than 10 GB free");
  expect(log).toEqual([]);
  freeBytes = 50 * 2 ** 30;
  await expect(terminal("blue-fox", "one", () => false).pty.ready).rejects.toThrow();
  await settled();
  expect(host.active).toBe(false);
  for (const { pty } of [refused, full]) pty.kill("SIGKILL");
});

it.skipIf(process.platform !== "linux")("removes what was kept for a workspace that is gone", async () => {
  const { host, root, log, terminal } = made();
  for (const name of ["blue-fox", "red-owl"]) { const { pty } = terminal(name); await pty.ready; }
  const left = () => vi.waitFor(() => { const names = readdirSync(join(root, "spaces")); expect(names.filter(name => name.startsWith(".gone-"))).toEqual([]); return names; }, { timeout: 5_000 });
  await host.forget("blue-fox");
  expect(await left()).toEqual(["red-owl.one"]);
  await host.stop();
  expect(log.slice(-2)).toEqual(["watch stopped", "groups closed"]);
  host.forgetAllBut(new Set(["red-owl"]));
  expect(await left()).toEqual(["red-owl.one"]);
  mkdirSync(join(root, "spaces", ".gone-before"));
  host.forgetAllBut(new Set(["red-owl"]));
  expect(await left()).toEqual(["red-owl.one"]);
  host.forgetAllBut(new Set());
  expect(await left()).toEqual([]);
});

it.skipIf(process.platform !== "linux" || process.getuid!() === 0)("keeps names and folders of tools for the owner of the profile", async () => {
  const root = join(folder(), "host"), tools = folder(), phrase = randomUUID(), lines: string[] = [], io = { out: (line: string) => lines.push(line), err: (line: string) => lines.push(line) };
  expect(await runInternalHost(["init", "--profile", root], { io, secret: async () => phrase }), lines.join()).toBe(0);
  chmodSync(tools, 0o755);
  const spaces = async (...args: string[]) => { lines.length = 0; return [await runInternalHost(["spaces", ...args, "--profile", root], { io }), lines.join("\n")] as const; };
  expect(await spaces("allow", "Packages.Example.com")).toEqual([0, "packages.example.com is in the spaces of this computer that open from now on."]);
  for (const name of ["localhost", "10.0.0.1", "https://example.com", "example.com:443", "*.example.com", "::1"]) expect(await spaces("allow", name)).toEqual([1, expect.stringContaining("Give one full name")]);
  expect(await spaces("add-tools", tools)).toEqual([0, expect.stringContaining("is in the spaces")]);
  expect(await spaces("add-tools", root)).toEqual([1, expect.stringContaining("Everybody in a space could read them.")]);
  expect(readSpacesSetting(root)).toEqual({ version: 1, names: ["packages.example.com"], tools: [tools] });
  expect((await spaces("status"))[1]).toContain("Allowed besides the usual 19 names for packages: packages.example.com\nTools: " + tools);
  await spaces("disallow", "packages.example.com");
  await spaces("remove-tools", tools);
  expect(readSpacesSetting(root)).toEqual({ version: 1, names: [], tools: [] });
  for (const args of [[], ["allow"], ["status", "x"], ["allow", "a.b", "c.d"], ["open"]]) expect((await spaces(...args))[0]).toBe(2);
  expect(await runInternalHost(["spaces", "status"], { io })).toBe(2);
  writeFileSync(join(root, "spaces.json"), "{", { mode: 0o600 });
  expect(readSpacesSetting(root)).toEqual({ names: [], tools: [], damaged: true });
  expect((await spaces("status"))[1]).toContain("only the usual names are allowed");
});

it.skipIf(process.platform !== "linux")("refuses a folder of tools that holds somebody's files or that others can change", async () => {
  const at = folder(), profile = join(at, "profile"), tools = join(at, "tools"), open = join(at, "open"), link = join(at, "link");
  for (const path of [profile, tools, open, join(profile, "inner")]) mkdirSync(path);
  chmodSync(open, 0o777);
  symlinkSync(tools, link);
  const why = (path: string, home = join(at, "elsewhere", "home")) => toolsProblem(path, profile, home);
  expect(await why(tools)).toBeNull();
  for (const path of [at, "/", profile, join(profile, "inner")]) expect(await why(path)).toContain("Everybody in a space could read them.");
  expect(await why(tools, join(tools, "home"))).toContain("Everybody in a space could read them.");
  expect(await why(open)).toContain("can be changed by another account");
  mkdirSync(join(tools, "share"));
  writeFileSync(join(tools, "share", "auth.json"), "{}", { mode: 0o600 });
  expect(await why(tools)).toBe(`${join(tools, "share", "auth.json")} is only for this account. Everybody in a space could read it.`);
  expect(await why(link)).toContain("reached through a link");
  expect(await why("/etc")).toContain("belongs to the system");
  expect(await why(join(at, "missing"))).toContain("There is no folder");
  expect(await why("tools")).toContain("absolute path");
});

it.skipIf(process.platform !== "linux")("answers everybody else while it clears away what somebody left", async () => {
  const { host, root, checkout } = made(), folderOf = join(root, "spaces", "blue-fox.one"), temp = join(folderOf, "tmp");
  mkdirSync(temp, { recursive: true });
  execFileSync("/usr/bin/python3", ["-c", "import os, sys\nfor at in range(100):\n  os.mkdir('%s/%d' % (sys.argv[1], at))\n  for k in range(1000): os.close(os.open('%s/%d/%d' % (sys.argv[1], at, k), os.O_CREAT))\nos.chmod(sys.argv[1] + '/1', 0)", temp]);
  const cleared = discard(temp), [gone] = readdirSync(folderOf), left = () => { try { return readdirSync(join(folderOf, gone!)).length; } catch { return 0; } };
  expect([readdirSync(folderOf), left()]).toEqual([[expect.stringMatching(/^\.gone-/)], 100]);
  // Others get their turn while the files go, so they see it half done. How long a turn waits only says how busy the machine is.
  const halfDone = new Set<number>();
  const timer = setInterval(() => { const now = left(); if (now > 0 && now < 100) halfDone.add(now); }, 5);
  onTestFinished(() => clearInterval(timer));
  await cleared;
  expect(left()).toBe(0);
  expect(halfDone.size).toBeGreaterThan(0);
  await (await host.command("blue-fox", "one", checkout, "x", () => {}, () => true)).stop();
  await host.forget("blue-fox");
  await vi.waitFor(() => expect(readdirSync(join(root, "spaces"))).toEqual([]), { timeout: 20_000 });
}, 240_000);

it.skipIf(process.platform !== "linux")("a terminal in a closed space waits for its own reader without holding up other jobs", async () => {
  const cwd = folder();
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", INSIDE, "3", "0"], {
    cwd, stdio: ["ignore", "ignore", "ignore", "pipe"],
  });
  const control = child.stdio[3] as Duplex;
  const lines = createInterface({ input: control });
  onTestFinished(() => { lines.close(); control.destroy(); child.kill(); });
  const write = (request: object) => control.write(JSON.stringify(request) + "\n");
  const output: string[] = [];
  let received = 0, finished = false, reading = false;
  lines.on("line", line => {
    const message = JSON.parse(line);
    if (message.id === "shell" && message.out) {
      received += Buffer.from(message.out, "base64").length;
      if (reading) write({ to: "shell", read: true });
    }
    if (message.id === "other" && message.out) output.push(Buffer.from(message.out, "base64").toString());
    if (message.id === "shell" && message.exit === 0) finished = true;
  });
  write({ id: "shell", cwd, argv: ["/usr/bin/head", "-c", "1048576", "/dev/zero"], size: [80, 24] });
  await vi.waitFor(() => expect(received).toBeGreaterThan(0));
  const first = received;
  write({ id: "other", cwd, argv: ["/usr/bin/printf", "answer"] });
  await vi.waitFor(() => expect(output).toEqual(["answer"]));
  expect(received).toBe(first);
  expect(first).toBeLessThanOrEqual(65536);
  reading = true;
  write({ to: "shell", read: true });
  await vi.waitFor(() => expect(finished).toBe(true), { timeout: 5000 });
  expect(received).toBe(1048576);
});

posixOnly("lets the host hold a closed space's next chunk while it still takes input", async () => {
  const { terminal, jobs } = made(), { pty } = terminal();
  await pty.ready;
  const more = vi.fn(), job = jobs[0]!;
  pty.pause!();
  job.options.readNext!(more);
  pty.write("\x03");
  expect(job.typed).toEqual(["\x03"]);
  expect(more).not.toHaveBeenCalled();
  pty.resume!();
  pty.resume!();
  expect(more).toHaveBeenCalledOnce();
  job.options.readNext!(more);
  expect(more).toHaveBeenCalledTimes(2);
  job.exit(0);
});
