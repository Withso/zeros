import { ed25519 } from "@noble/curves/ed25519.js";

export interface Ticket {
  revision: number;
  org: string;
  limit: number | null;
  machine: string;
  write: boolean;
  organization: boolean;
  account?: string | null;
  person: boolean;
  expires: number;
}
// The issuer fixes the machine prefix. A tab edit is a history label only.
// Protected paths still require their own write authority.
export function desktopTicket(ticket: Ticket) {
  return !!ticket.account && ticket.machine.startsWith("desktop-");
}
export function canLabelPerson(ticket: Ticket) {
  return ticket.person || desktopTicket(ticket);
}
export function encode(input: Uint8Array) {
  return btoa(String.fromCharCode(...input))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
function decode(value: string) {
  const bytes = Uint8Array.from(atob(value.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  if (encode(bytes) !== value) throw Error("encoding");
  return bytes;
}
export const maxTicket = 32768;
const name = (v: unknown): v is string => typeof v === "string" && /^[\w-]{1,128}$/.test(v);
function signed<T>(key: string | undefined, value: string | null, domain: string): T | undefined {
  if (!key || !value || value.length > maxTicket) return;
  try {
    const [body, signature, ...extra] = value.split(".");
    if (
      extra.length ||
      !ed25519.verify(decode(signature), new TextEncoder().encode(domain + body), decode(key), { zip215: false })
    )
      return;
    return JSON.parse(new TextDecoder().decode(decode(body))) as T;
  } catch {
    return;
  }
}

type Wire = Omit<Ticket, "organization" | "org" | "limit"> & {
  access: Record<string, [string, number | null, boolean]>;
};
export function verify(key: string | undefined, value: string | null, drive: string, now: number): Ticket | undefined {
  const ticket = verifyUpgrade(key, value, drive, now);
  return ticket === "expired" ? undefined : ticket;
}
export function verifyUpgrade(
  key: string | undefined,
  value: string | null,
  drive: string,
  now: number,
): Ticket | "expired" | undefined {
  const t = signed<Wire>(key, value, "drive-v1.");
  const scope = t?.access?.[drive];
  if (
    !t ||
    !name(drive) ||
    !Array.isArray(scope) ||
    !name(t.machine) ||
    !Number.isSafeInteger(t.revision) ||
    t.revision < 1 ||
    typeof t.write !== "boolean" ||
    (t.account != null &&
      (typeof t.account !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(t.account))) ||
    typeof t.person !== "boolean" ||
    !Number.isSafeInteger(t.expires) ||
    t.expires > now + 65 * 60000
  )
    return;
  const [org, limit, organization] = scope;
  if (
    !name(org) ||
    typeof organization !== "boolean" ||
    (limit !== null && (!Number.isSafeInteger(limit) || limit <= 0))
  )
    return;
  if (t.expires <= now) return "expired";
  return {
    machine: t.machine,
    revision: t.revision,
    write: t.write,
    account: t.account ?? null,
    person: t.person,
    expires: t.expires,
    org,
    limit,
    organization,
  };
}

type Removal = {
  drive: string;
  machine: string;
  revision: number;
  expires: number;
};
export function removal(key: string | undefined, value: string | null, now: number) {
  const r = signed<Removal>(key, value, "drive-remove-v1.");
  if (
    r &&
    name(r.drive) &&
    name(r.machine) &&
    Number.isSafeInteger(r.revision) &&
    r.revision > 0 &&
    Number.isSafeInteger(r.expires) &&
    r.expires > now &&
    r.expires <= now + 300000
  )
    return r;
}

type Space = Omit<Removal, "machine"> & { org: string; binned: boolean };
export function spaceChange(key: string | undefined, value: string | null, now: number) {
  const r = signed<Space>(key, value, "drive-space-v1.");
  if (
    r &&
    name(r.drive) &&
    name(r.org) &&
    typeof r.binned === "boolean" &&
    Number.isSafeInteger(r.revision) &&
    r.revision > 0 &&
    Number.isSafeInteger(r.expires) &&
    r.expires > now &&
    r.expires <= now + 300000
  )
    return r;
}

type Empty = { drive: string; org: string; step: "close" | "objects" | "room"; expires: number };
export function emptyCommand(key: string | undefined, value: string | null, now: number) {
  const r = signed<Empty>(key, value, "drive-empty-v1.");
  if (
    r &&
    name(r.drive) &&
    name(r.org) &&
    ["close", "objects", "room"].includes(r.step) &&
    Number.isSafeInteger(r.expires) &&
    r.expires > now &&
    r.expires <= now + 300000
  )
    return r;
}
