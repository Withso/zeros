import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type NetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { openDoor, reachable } from "../space/door";
import { COUNT } from "../space/count";
import { spaceFilter } from "../space/filter";
import { groupsProblem, watchesProblem } from "../space/groups";
import { whom } from "../space/watch";

it.each([
  ["8.8.8.8", true], ["2606:4700::1111", true], ["127.0.0.1", false], ["0.0.0.0", false], ["10.1.2.3", false], ["172.31.0.1", false], ["192.168.1.1", false], ["100.64.0.1", false],
  ["169.254.169.254", false], ["224.0.0.1", false], ["255.255.255.255", false], ["::1", false], ["::", false], ["::ffff:10.0.0.1", false], ["64:ff9b::a00:1", false], ["2002:a00:1::", false],
  ["fe80::1", false], ["fd00::1", false], ["example.com", false],
])("%s is reachable from a closed space: %s", (address, expected) => { expect(reachable(address)).toBe(expected); });

it.skipIf(process.platform === "win32")("lets a space out only by HTTPS, to allowed names and the addresses it checked", async () => {
  const folder = mkdtempSync(join(tmpdir(), "door-")), path = join(folder, "door.sock"), refused: string[] = [], dialed: NetConnectOpts[] = [];
  const far = createServer(client => client.pipe(client));
  await new Promise<void>(done => far.listen(0, "127.0.0.1", done));
  const answers: Record<string, string[][]> = { "good.example": [["2606:4700::1", "93.184.215.14"]], "inside.example": [["10.0.0.1"]], "mixed.example": [["93.184.215.14", "::1"]], "none.example": [[]] };
  let looks = 0;
  const door = await openDoor(path, { names: Object.keys(answers), refused: (_, text) => { refused.push(text); },
    lookup: async (name: string) => { looks++; return answers[name]![0]!.map(address => ({ address })); },
    dial: (options: NetConnectOpts) => { dialed.push(options); return connect((far.address() as AddressInfo).port, "127.0.0.1"); } });
  onTestFinished(() => { door.close(); far.close(); rmSync(folder, { recursive: true, force: true }); });
  const ask = (head: string, more = "") => new Promise<string>(done => {
    let text = "";
    const client = connect(path, () => client.write(head + "\r\n\r\n" + more));
    client.on("data", data => { text += String(data); if (!more || text.endsWith(more)) client.end(); }).on("close", () => done(text)).on("error", () => done(text));
  });
  const first = async (head: string) => (await ask(head)).split("\r\n")[0];
  expect(await ask("CONNECT good.example:443 HTTP/1.1", "hello")).toBe("HTTP/1.1 200 Connection established\r\n\r\nhello");
  expect([looks, dialed.length]).toEqual([1, 1]);
  const given = await new Promise((done, fail) => (dialed[0] as { lookup: (name: string, options: object, done: (error: Error | null, found: unknown) => void) => void })
    .lookup("good.example", { all: true }, (error, found) => error ? fail(error) : done(found)));
  expect(given).toEqual([{ address: "2606:4700::1", family: 6 }, { address: "93.184.215.14", family: 4 }]);
  expect(looks).toBe(1);
  expect(await first("CONNECT other.example:443 HTTP/1.1")).toBe("HTTP/1.1 403 other.example isn't allowed on this computer. Its administrator can add it.");
  for (const name of ["inside", "mixed", "none"]) expect(await first(`CONNECT ${name}.example:443 HTTP/1.1`)).toBe(`HTTP/1.1 403 ${name}.example leads into this computer's own network.`);
  expect(await first("CONNECT good.example:80 HTTP/1.1")).toMatch(/^HTTP\/1\.1 403 good\.example:80 isn't allowed/);
  for (const head of ["GET http://good.example/ HTTP/1.1", "CONNECT 10.0.0.1:443:443 HTTP/1.1", "nonsense"]) expect(await first(head)).toBe("HTTP/1.1 403 Only HTTPS leaves this space.");
  expect(refused).toHaveLength(8);
  expect(dialed).toHaveLength(1);
});

it.skipIf(process.platform === "win32")("says when a space knocks at its door without end, and not for one busy second", async () => {
  const folder = mkdtempSync(join(tmpdir(), "door-")), path = join(folder, "door.sock");
  let told = 0, at = 1_000;
  const clock = vi.spyOn(performance, "now").mockImplementation(() => at);
  const door = await openDoor(path, { names: [], tooMany: () => { told++; } });
  onTestFinished(() => { clock.mockRestore(); door.close(); rmSync(folder, { recursive: true, force: true }); });
  const knock = async (times: number) => { for (let left = times; left > 0; left -= 50) await Promise.all(Array.from({ length: Math.min(50, left) }, () => new Promise<void>(done => { const client = connect(path, () => client.end()); client.on("close", () => done()).on("error", () => done()).resume(); }))); at += 1_000; };
  for (const times of [600, 600, 20, 600, 600]) await knock(times);
  await knock(1);
  expect(told).toBe(0);
  for (const times of [600, 600, 600, 600]) await knock(times);
  expect(told).toBe(1);
});

/** Runs the filter as the kernel does, for one call. */
function decide(program: Buffer, call: { arch: number; number: number; first?: number; second?: number; third?: number; high?: number }) {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(call.number >>> 0, 0); data.writeUInt32LE(call.arch >>> 0, 4); data.writeUInt32LE((call.first ?? 0) >>> 0, 16); data.writeUInt32LE((call.second ?? 0) >>> 0, 24); data.writeUInt32LE((call.third ?? 0) >>> 0, 32); data.writeUInt32LE((call.high ?? 0) >>> 0, 36);
  let value = 0;
  for (let at = 0; at * 8 < program.length; at++) {
    const code = program.readUInt16LE(at * 8), yes = program[at * 8 + 2]!, no = program[at * 8 + 3]!, k = program.readUInt32LE(at * 8 + 4);
    if (code === 0x06) return k === 0x7fff0000 ? "allowed" : k & 0xffff;
    if (code === 0x20) value = data.readUInt32LE(k);
    else at += (code === 0x15 ? value === k : code === 0x35 ? value >= k : (value & k) !== 0) ? yes : no;
  }
  throw new Error("The filter has no end.");
}

it.each([["x64", 0xc000003e, { read: 0, fallocate: 285, keyctl: 250, unshare: 272, clone: 56, ioctl: 16, socket: 41, io_setup: 206, setrlimit: 160, prlimit: 302 }], ["arm64", 0xc00000b7, { read: 63, fallocate: 47, keyctl: 219, unshare: 97, clone: 220, ioctl: 29, socket: 198, io_setup: 0, setrlimit: 164, prlimit: 261 }]] as const)(
  "closes the same system calls on %s", (name, arch, n) => {
    const program = spaceFilter(name) as Buffer, ask = (number: number, first?: number, second?: number, third?: number, high?: number) => decide(program, { arch, number, first, second, third, high });
    expect([ask(n.read), ask(n.clone, 0x11), ask(n.unshare, 0x400), ask(n.ioctl, 0, 0x5401), ask(n.socket, 1), ask(n.socket, 2), ask(n.socket, 10)]).toEqual(Array(7).fill("allowed"));
    expect([ask(n.fallocate), ask(425), ask(426), ask(435), ask(n.keyctl), ask(n.io_setup)]).toEqual([95, 38, 38, 38, 38, 38]);
    expect([0, 4, 9, 15].map(protocol => ask(n.socket, 16, 3, protocol))).toEqual(["allowed", "allowed", 93, 93]);
    // Says yes to a change of how a crash is written down, and changes nothing. Other limits and reading are free.
    expect([ask(n.setrlimit, 4), ask(n.prlimit, 0, 4, 0x1000), ask(n.prlimit, 0, 4, 0, 0x7f)]).toEqual([0, 0, 0]);
    expect([ask(n.setrlimit, 7), ask(n.prlimit, 0, 7, 0x1000), ask(n.prlimit, 0, 4, 0)]).toEqual(Array(3).fill("allowed"));
    expect([ask(n.clone, 0x10000011), ask(n.unshare, 0x10000000), ask(n.ioctl, 0, 0x5412), ask(n.socket, 40), ask(n.socket, 38)]).toEqual([1, 1, 1, 97, 97]);
    expect(decide(program, { arch: 0x40000003, number: 3 })).toBe(1);
    if (name === "x64") expect(ask(0x40000000 + n.fallocate)).toBe(1);
  });

it("is code that the proof can run in Node as it is, without a build", () => {
  const proof = new URL("../../../../../../scripts/internal-release/space/product.mjs", import.meta.url).href;
  expect(execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `const all = await import(${JSON.stringify(proof)}); console.log(Object.keys(all).join())`], { encoding: "utf8" }).trim()).toBe("door,groups,space,spaces,watch");
});

it("has no filter for a processor whose numbers it doesn't know", () => { expect(spaceFilter("riscv64")).toBeNull(); });

it("asks for a number of watched files that no space can use up", () => {
  expect(watchesProblem(3_792_339, 8 * 2 ** 30)?.text).toMatch(/^One person could use up the account's watched files\. An administrator runs: echo fs\.epoll\.max_user_watches=100000000000 \| sudo tee \S+ && sudo sysctl -p \S+$/);
  expect(watchesProblem(100_000_000_000, 2 ** 43)).toBeNull();
  expect(groupsProblem(["memory", "pids"])).toBeNull();
});

describe("whom to end when the disk runs low", () => {
  const row = (name: string, before: number | null, now: number, unknown = false) => ({ name, before: before === null ? undefined : { bytes: before, files: 0, memory: 0 }, now: { bytes: now, files: 0, memory: 0, unknown } });
  const chosen = (rows: ReturnType<typeof row>[], facts = {}) => whom("bytes", rows, { fell: 1000, rate: 100, alone: 0, again: false, most: 20_000, ...facts })?.map(one => one.name);
  it("is whoever grew most, not whoever holds most", () => { expect(chosen([row("large", 9000, 9010), row("taker", 0, 900)])).toEqual(["taker"]); });
  it("is everybody over their own limit", () => { expect(chosen([row("a", 0, 20_001), row("b", 0, 900)])).toEqual(["a"]); });
  it("is nobody while somebody outside the spaces takes it", () => { expect(chosen([row("a", 10, 20), row("b", 0, 0, true)], { alone: 90, again: true })).toBeUndefined(); });
  it("is nobody the first time that nothing explains it, and then one that couldn't be counted", () => {
    const rows = [row("large", 9000, 9000), row("hidden", 10, 10, true), row("quiet", 5, 5)];
    expect(chosen(rows)).toEqual([]);
    expect(chosen(rows, { again: true })).toEqual(["hidden"]);
    expect(chosen(rows.filter(one => one.name !== "hidden"), { again: true })).toEqual(["large"]);
  });
  it("counts one that was never counted before among them", () => { expect(chosen([row("large", 9000, 9000), row("new", null, 10)], { again: true })).toEqual(["new"]); });
});

describe.skipIf(process.platform !== "linux" || process.getuid!() === 0)("the count of what a space holds", () => {
  const count = (group: string, still: boolean, ...folders: string[]) => JSON.parse(execFileSync("/usr/bin/python3", ["-I", "-S", "-c", COUNT, group, "10", still ? "frozen" : "-", ...folders], { encoding: "utf8" }));
  const folder = () => { const path = mkdtempSync(join(tmpdir(), "count-")); onTestFinished(() => { execFileSync("/bin/chmod", ["-R", "u+rwX", path]); rmSync(path, { recursive: true, force: true }); }); return path; };
  it("opens closed folders only while the space stands still, and closes them again", () => {
    const path = folder(), closed = join(path, "closed");
    mkdirSync(join(closed, "again"), { recursive: true });
    writeFileSync(join(closed, "again", "file"), Buffer.alloc(2 ** 20, 1));
    chmodSync(join(closed, "again"), 0); chmodSync(closed, 0);
    expect(count(path, false, path)).toMatchObject({ closed: true, unknown: true });
    expect(statSync(closed).mode & 0o777).toBe(0);
    const row = count(path, true, path);
    expect(row).toMatchObject({ closed: false, unknown: false, files: 4 });
    expect(row.bytes).toBeGreaterThanOrEqual(2 ** 20);
    expect(statSync(closed).mode & 0o777).toBe(0);
  });
  it("changes only the folder it opened, though Git puts a link in its place meanwhile", async () => {
    const path = folder(), own = folder(), closed = join(path, "closed"), many = join(path, "many");
    mkdirSync(many); mkdirSync(closed); chmodSync(closed, 0);
    for (let at = 0; at < 20_000; at++) writeFileSync(join(many, String(at)), "");
    const child = spawn("/usr/bin/python3", ["-I", "-S", "-c", COUNT, path, "10", "frozen", path], { stdio: "ignore" }), ended = new Promise(done => child.once("close", done));
    while ((statSync(closed).mode & 0o777) === 0) if (child.exitCode !== null) throw new Error("It never opened the folder.");
    rmdirSync(closed); symlinkSync(own, closed);
    await ended;
    expect(statSync(own).mode & 0o777).toBe(0o700);
  });
  it.each([["", false], ["ctypes.CDLL(None).prctl(4, 0, 0, 0, 0)", true]])("counts files without a name and locks, or says that it can't: %s", async (more, unknown) => {
    const path = folder(), child = spawn("/usr/bin/python3", ["-I", "-c", `
import ctypes, fcntl, os, struct, sys, time
f = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR); os.write(f, bytes(range(256)) * 4096); os.unlink(sys.argv[1])
for at in (0, 4, 8): fcntl.fcntl(f, fcntl.F_SETLK, struct.pack("hhqqi", fcntl.F_WRLCK, 0, at, 1, 0))
${more}
print("ready", flush=True); time.sleep(60)`, join(path, "gone")], { stdio: ["ignore", "pipe", "ignore"] });
    onTestFinished(() => { child.kill("SIGKILL"); });
    await new Promise(done => child.stdout.once("data", done));
    const group = folder();
    writeFileSync(join(group, "cgroup.procs"), child.pid + "\n");
    const row = count(group, true, path);
    expect(row.unknown).toBe(unknown);
    if (!unknown) { expect(row.locks).toBe(3); expect(row.bytes).toBeGreaterThanOrEqual(2 ** 20); }
  });
});
