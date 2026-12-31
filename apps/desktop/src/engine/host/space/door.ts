// The one way out of a closed space: HTTPS to names the administrator allows. It looks a name up itself, and connects
// only to addresses it checked, so that no name can lead back to this computer or its network.
import { lookup as resolve } from "node:dns/promises";
import { BlockList, connect, createServer, isIP, type NetConnectOpts, type Socket } from "node:net";

export const NAMES = ["registry.npmjs.org", "registry.yarnpkg.com", "repo.yarnpkg.com", "nodejs.org", "pypi.org", "files.pythonhosted.org",
  "crates.io", "index.crates.io", "static.crates.io", "github.com", "codeload.github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com",
  "proxy.golang.org", "sum.golang.org", "rubygems.org", "index.rubygems.org", "repo1.maven.org", "repo.maven.apache.org"];
const LIMIT = 64;
/** So often a second, for so many seconds on end, and it is no longer somebody who installs something. */
const OFTEN = 500, LONG = 3;

const closed = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) closed.addSubnet(net, bits, "ipv4");
/** Of IPv6 only the global range, without the parts that carry an IPv4 address or are documentation. */
const global = new BlockList(), carries = new BlockList();
global.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) carries.addSubnet(net, bits, "ipv6");
export const reachable = (address: string) => isIP(address) === 4 ? !closed.check(address, "ipv4") : isIP(address) === 6 && global.check(address, "ipv6") && !carries.check(address, "ipv6");

export interface Door { close(): void }
export interface DoorOptions {
  names?: readonly string[];
  lookup?: (name: string) => Promise<{ address: string }[]>;
  /** Hears the words somebody in the space got, for a tool that shows only a number. */
  refused?: (name: string | null, text: string) => void;
  dial?: (options: NetConnectOpts) => Socket;
  /** Told once, when programs ask more than 500 times a second for three seconds on end. */
  tooMany?: () => void;
}

/** For whatever a space may ask for: tells once when it does so more than 500 times a second for three seconds on end. */
export function knocks(tooMany: () => void): () => void {
  let second = 0, asked = 0, busy = 0, told = false;
  return () => {
    const now = Math.floor(performance.now() / 1_000);
    if (now !== second) {
      busy = now === second + 1 && asked > OFTEN ? busy + 1 : 0;
      second = now;
      asked = 0;
    }
    asked++;
    if (busy >= LONG && !told) { told = true; tooMany(); }
  };
}

export function openDoor(path: string, { names = NAMES, lookup = name => resolve(name, { all: true }), refused = () => {}, tooMany = () => {}, dial = connect }: DoorOptions = {}): Promise<Door> {
  const allowed = new Set(names), sockets = new Set<Socket>();
  const answer = (client: Socket, status: number, text: string) => client.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: text/plain\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(text) + 1}\r\n\r\n${text}\n`);
  const no = (client: Socket, name: string | null, text: string) => { refused(name, text); answer(client, 403, text); };
  const knock = knocks(tooMany);
  const server = createServer(client => {
    knock();
    if (sockets.size >= LIMIT * 2) return client.destroy();
    sockets.add(client);
    client.on("error", () => client.destroy()).on("close", () => sockets.delete(client)).setTimeout(5 * 60_000, () => client.destroy());
    let head: Buffer = Buffer.alloc(0);
    const read = async (data: Buffer) => {
      head = Buffer.concat([head, data]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) { if (head.length > 8192) client.destroy(); return; }
      client.off("data", read);
      client.pause();
      const [, method, target] = /^([A-Z]+) (\S+) HTTP\/1\.[01]\r\n/.exec(head.subarray(0, end + 2).toString("latin1")) ?? [];
      const [, name, port] = /^([a-z0-9.-]{1,253}):([0-9]{1,5})$/i.exec(method === "CONNECT" ? target! : "") ?? [];
      if (!name) return no(client, null, "Only HTTPS leaves this space.");
      const host = name.toLowerCase().replace(/\.$/, "");
      if (port !== "443" || !allowed.has(host)) return no(client, host, `${host}${port === "443" ? "" : ":" + port} isn't allowed on this computer. Its administrator can add it.`);
      let found: { address: string }[];
      try { found = await lookup(host); } catch { return answer(client, 502, `${host} can't be found.`); }
      // One address that leads inside is enough to refuse the name: which one gets used must not be up to its owner.
      if (!found.length || !found.every(({ address }) => reachable(address))) return no(client, host, `${host} leads into this computer's own network.`);
      // Tries the checked addresses in turn, since a computer may have no way to an IPv6 one. No second look at the name.
      const checked = found.map(({ address }) => ({ address, family: isIP(address) }));
      const server = dial({ host, port: 443, autoSelectFamily: true, lookup: (_: string, __: object, done: (error: null, found: typeof checked) => void) => done(null, checked) } as NetConnectOpts);
      let through = false;
      sockets.add(server);
      server.on("error", () => { if (through) client.destroy(); else answer(client, 502, `${host} can't be reached.`); }).on("close", () => { sockets.delete(server); if (through) client.destroy(); });
      client.on("close", () => server.destroy());
      server.once("connect", () => {
        through = true;
        client.write("HTTP/1.1 200 Connection established\r\n\r\n");
        const rest = head.subarray(end + 4);
        if (rest.length) server.write(rest);
        client.pipe(server).pipe(client);
      });
    };
    client.on("data", read);
  });
  return new Promise((done, fail) => {
    server.once("error", fail).listen(path, () => done({ close() { server.close(); for (const socket of sockets) socket.destroy(); } }));
  });
}
