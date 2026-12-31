// Whether an address in a page of a workspace elsewhere ends up on this Mac, whatever its name is.
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import type { Session } from "electron";
import { leadsToThisComputer } from "../shared/loopback-url";

const LOOKUP_MS = 5_000;

/** One of the addresses this Mac has in its networks right now. */
export function isOwnAddress(address: string): boolean {
  const own = new BlockList();
  for (const { address: mine, family } of Object.values(networkInterfaces()).flatMap(rows => rows ?? [])) own.addAddress(mine.split("%")[0]!, family === "IPv6" ? "ipv6" : "ipv4");
  return own.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

function isHere(address: string): boolean {
  const plain = address.split("%")[0]!, version = isIP(plain);
  return version !== 0 && (isOwnAddress(plain) || leadsToThisComputer(`http://${version === 6 ? `[${plain}]` : plain}/`));
}

function nameOf(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url);
    return /^https?:$/.test(protocol) ? hostname.replace(/^\[|\]$/g, "") : null;
  } catch {
    return null;
  }
}

/** Null when there is no answer, or none in time. */
function answer<T>(asked: Promise<T>): Promise<T | null> {
  let late: NodeJS.Timeout;
  return Promise.race([asked.catch(() => null), new Promise<null>(resolve => { late = setTimeout(resolve, LOOKUP_MS, null); })]).finally(() => clearTimeout(late));
}

/** `reached` is the address that answered, where Electron names it. */
export async function leadsHere(session: Pick<Session, "resolveHost" | "resolveProxy">, url: string, reached?: string): Promise<boolean> {
  if (leadsToThisComputer(url)) return true;
  const name = nameOf(url);
  if (!name) return false;
  if (isIP(name)) return isHere(name);
  if (reached && !isHere(reached)) return false;
  // Through a proxy on this Mac every page is answered from here. Then only its name can tell.
  if (reached && await answer(session.resolveProxy(url)) === "DIRECT") return true;
  return (await answer(session.resolveHost(name)))?.endpoints.some(({ address }) => isHere(address)) ?? false;
}
