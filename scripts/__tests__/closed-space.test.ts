import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type NetConnectOpts } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
// @ts-expect-error -- a plain script
import { openDoor, reachable } from "../internal-release/space/door.mjs";
// @ts-expect-error -- a plain script
import { spaceFilter } from "../internal-release/space/filter.mjs";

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
  const door = await openDoor(path, { names: Object.keys(answers), refused: (_: string, text: string) => refused.push(text),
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

/** Runs the filter as the kernel does, for one call. */
function decide(program: Buffer, call: { arch: number; number: number; first?: number; second?: number }) {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(call.number >>> 0, 0); data.writeUInt32LE(call.arch >>> 0, 4); data.writeUInt32LE((call.first ?? 0) >>> 0, 16); data.writeUInt32LE((call.second ?? 0) >>> 0, 24);
  let value = 0;
  for (let at = 0; at * 8 < program.length; at++) {
    const code = program.readUInt16LE(at * 8), yes = program[at * 8 + 2]!, no = program[at * 8 + 3]!, k = program.readUInt32LE(at * 8 + 4);
    if (code === 0x06) return k === 0x7fff0000 ? "allowed" : k & 0xffff;
    if (code === 0x20) value = data.readUInt32LE(k);
    else at += (code === 0x15 ? value === k : code === 0x35 ? value >= k : (value & k) !== 0) ? yes : no;
  }
  throw new Error("The filter has no end.");
}

it.each([["x64", 0xc000003e, { read: 0, fallocate: 285, keyctl: 250, unshare: 272, clone: 56, ioctl: 16, socket: 41 }], ["arm64", 0xc00000b7, { read: 63, fallocate: 47, keyctl: 219, unshare: 97, clone: 220, ioctl: 29, socket: 198 }]] as const)(
  "closes the same system calls on %s", (name, arch, n) => {
    const program = spaceFilter(name) as Buffer, ask = (number: number, first?: number, second?: number) => decide(program, { arch, number, first, second });
    expect([ask(n.read), ask(n.clone, 0x11), ask(n.unshare, 0x400), ask(n.ioctl, 0, 0x5401), ask(n.socket, 1), ask(n.socket, 2), ask(n.socket, 10)]).toEqual(Array(7).fill("allowed"));
    expect([ask(n.fallocate), ask(425), ask(426), ask(435), ask(n.keyctl)]).toEqual([95, 38, 38, 38, 38]);
    expect([ask(n.clone, 0x10000011), ask(n.unshare, 0x10000000), ask(n.ioctl, 0, 0x5412), ask(n.socket, 40), ask(n.socket, 38)]).toEqual([1, 1, 1, 97, 97]);
    expect(decide(program, { arch: 0x40000003, number: 3 })).toBe(1);
    if (name === "x64") expect(ask(0x40000000 + n.fallocate)).toBe(1);
  });

it("has no filter for a processor whose numbers it doesn't know", () => { expect(spaceFilter("riscv64")).toBeNull(); });
