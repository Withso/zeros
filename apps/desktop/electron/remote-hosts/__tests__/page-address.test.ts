import { createServer, connect, type AddressInfo, type NetConnectOpts, type Socket } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { connectPublic, pageTarget } from "../page-address";

afterEach(() => { vi.restoreAllMocks(); });

it.each<[string, ReturnType<typeof pageTarget>]>([
  ["localhost", { kind: "computer", port: 5173 }], ["LOCALHOST.", { kind: "computer", port: 5173 }], ["app.localhost", { kind: "computer", port: 5173 }],
  ["127.0.0.1", { kind: "computer", port: 5173, family: 4 }], ["[::1]", { kind: "computer", port: 5173, family: 6 }],
  ["example.com", { kind: "public", name: "example.com", port: 5173 }], ["8.8.8.8", { kind: "public", name: "8.8.8.8", port: 5173 }], ["[2606:4700::1111]", { kind: "public", name: "2606:4700::1111", port: 5173 }],
  // Every other way to write this Mac, its network, or a cloud machine's own data.
  ...["0.0.0.0", "127.0.0.2", "127.1.2.3", "[::]", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::7f00:1]", "10.0.0.1", "172.20.0.1", "192.168.1.1", "100.64.0.1", "169.254.169.254", "[fe80::1]", "[fd00:ec2::254]",
    "224.0.0.251", "[ff02::1]", "255.255.255.255", "100.100.100.200", "192.0.0.192", "168.63.129.16", "[64:ff9b::7f00:1]", "[64:ff9b::a9fe:a9fe]", "[64:ff9b::a83f:8110]", "[64:ff9b::808]", "[64:ff9b::]", "[2002:7f00:1::]", ""].map((host): [string, null] => [host, null]),
])("leads %s to %j", (host, target) => { expect(pageTarget(host, 5173)).toEqual(target); });

it("takes an IPv4 address inside IPv6 for that address, as a network without IPv4 writes it", () => {
  expect(pageTarget("[64:ff9b::808:808]", 443)).toMatchObject({ kind: "public" });
});

it("refuses a port that is none, and this Mac's own public address", () => {
  expect([pageTarget("localhost", 0), pageTarget("localhost", 65_536), pageTarget("localhost", Number.NaN)]).toEqual([null, null, null]);
  expect(pageTarget("93.184.215.14", 80)).not.toBeNull();
  vi.mocked(vi.spyOn(networks, "networkInterfaces")).mockReturnValue({ en0: [{ address: "93.184.215.14", family: "IPv4" }, { address: "2606:4700::7%en0", family: "IPv6" }] } as never);
  expect([pageTarget("93.184.215.14", 80), pageTarget("[2606:4700::7]", 80), pageTarget("93.184.215.15", 80)]).toEqual([null, null, { kind: "public", name: "93.184.215.15", port: 80 }]);
});
const networks = vi.hoisted(() => ({ networkInterfaces: null as unknown as typeof networkInterfaces }));
vi.mock("node:os", async original => { const os = await original<typeof import("node:os")>(); networks.networkInterfaces = os.networkInterfaces; return { ...os, networkInterfaces: () => networks.networkInterfaces() }; });

it("looks a name up once, and connects only to addresses it checked", async () => {
  const far = createServer(socket => socket.on("error", () => {}).end("far")), dialed: NetConnectOpts[] = [];
  await new Promise<void>(done => far.listen(0, "127.0.0.1", done));
  const names: Record<string, string[]> = { "good.example": ["93.184.215.14", "2606:4700::1"], "inside.example": ["127.0.0.1"], "mixed.example": ["93.184.215.14", "::1"], "none.example": [] };
  let looks = 0;
  const lookup = async (name: string) => { looks++; if (!names[name]) throw new Error("ENOTFOUND"); return names[name].map(address => ({ address, family: address.includes(":") ? 6 : 4 })); };
  const dial = ((options: NetConnectOpts) => {
    dialed.push(options);
    const socket = connect((far.address() as AddressInfo).port, "127.0.0.1");
    // As if it had gone where it was told to.
    Object.defineProperty(socket, "remoteAddress", { value: at });
    return socket;
  }) as typeof connect;
  let at = "93.184.215.14";
  const socket = await connectPublic("good.example", 80, { lookup, dial }) as Socket;
  expect(await new Promise(done => socket.once("data", data => done(String(data))))).toBe("far");
  const given = await new Promise(done => (dialed[0] as { lookup: (name: string, options: object, done: (error: null, found: unknown) => void) => void }).lookup("good.example", { all: true }, (_, found) => done(found)));
  expect([given, looks]).toEqual([[{ address: "93.184.215.14", family: 4 }, { address: "2606:4700::1", family: 6 }], 1]);
  const word = (name: string) => connectPublic(name, 80, { lookup, dial }).then(() => "connected", error => (error as { reason: string }).reason);
  for (const name of ["inside", "mixed", "none"]) expect(await word(`${name}.example`)).toBe("address");
  expect([await word("missing.example"), dialed.length]).toEqual(["no-name", 1]);
  // Checked on the address that is really connected to.
  at = "10.0.0.1";
  expect(await word("good.example")).toBe("address");
  far.close();
});
