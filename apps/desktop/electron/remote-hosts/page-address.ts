// Where an address in a page of another computer leads: to that computer, to the public internet, or nowhere.
import { lookup as resolve } from "node:dns/promises";
import { BlockList, connect, isIP, type LookupFunction, type Socket } from "node:net";
import { reachable } from "../../src/engine/host/space/door";
import { isOwnAddress } from "../this-computer";
import { PageRefused } from "./page-line";

export type PageTarget = { kind: "computer"; port: number; family?: 4 | 6 } | { kind: "public"; name: string; port: number };

/** `host` as a browser writes it. Null: nothing here may ask for it. */
export function pageTarget(host: string, port: number): PageTarget | null {
  const name = host.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (!name || !Number.isInteger(port) || port < 1 || port > 65_535) return null;
  if (name === "localhost" || name.endsWith(".localhost")) return { kind: "computer", port };
  if (name === "127.0.0.1") return { kind: "computer", port, family: 4 };
  if (name === "::1") return { kind: "computer", port, family: 6 };
  return isIP(name) && !open(name) ? null : { kind: "public", name, port };
}

/** As its proxy names it: a port of that computer, or null. */
export function portOf(value: string): number | null {
  const url = new URL(value), host = url.hostname.replace(/\.$/, "");
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]" ? Number(url.port) || (url.protocol === "https:" ? 443 : 80) : null;
}

/** Of a cloud machine, and in none of the ranges that nobody reaches from outside. */
const METADATA = new Set(["168.63.129.16"]);
/** `64:ff9b::/96`: how a network without IPv4 writes an IPv4 address. It is judged as that one. */
const carried = new BlockList();
carried.addSubnet("64:ff9b::", 96, "ipv6");
function inside(address: string): string {
  if (isIP(address) !== 6 || !carried.check(address, "ipv6")) return address;
  const last = new URL(`http://[${address}]/`).hostname.slice(1, -1).split("::")[1]!.split(":").map(part => Number.parseInt(part || "0", 16));
  const number = (last.at(-2) ?? 0) * 65_536 + last.at(-1)!;
  return [24, 16, 8, 0].map(bits => (number >>> bits) & 255).join(".");
}
/** Neither private in any way nor one of this Mac's own. */
function open(address: string): boolean {
  const plain = inside(address);
  return reachable(plain) && !METADATA.has(plain) && !isOwnAddress(plain);
}

export interface PublicDeps {
  lookup?: (name: string) => Promise<{ address: string; family: number }[]>;
  dial?: typeof connect;
  waitMs?: number;
}

/** A connection from this Mac. Its name is looked up once, and only an address that was checked is connected to. */
export async function connectPublic(name: string, port: number, { lookup = host => resolve(host, { all: true }), dial = connect, waitMs = 20_000 }: PublicDeps = {}): Promise<Socket> {
  const found = isIP(name) ? [{ address: name, family: isIP(name) }] : await lookup(name).catch(() => { throw new PageRefused("no-name"); });
  // Also when only one of them leads inside: which one is taken isn't sure.
  if (!found.length || !found.every(({ address }) => open(address))) throw new PageRefused("address");
  const checked: LookupFunction = (_, options, done) => options.all ? done(null, found) : done(null, found[0]!.address, found[0]!.family);
  return new Promise((resolve, reject) => {
    const socket = dial({ host: name, port, lookup: checked, autoSelectFamily: true, allowHalfOpen: true, noDelay: true });
    const fail = (reason: "closed" | "failed" | "address") => { clearTimeout(late); socket.destroy(); reject(new PageRefused(reason)); };
    const late = setTimeout(() => fail("failed"), waitMs);
    socket.once("error", () => fail("closed"));
    socket.once("connect", () => {
      if (!socket.remoteAddress || !open(socket.remoteAddress)) return fail("address");
      clearTimeout(late);
      socket.removeAllListeners("error").on("error", () => {});
      resolve(socket);
    });
  });
}
