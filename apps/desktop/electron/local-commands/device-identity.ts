import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { hostname } from "node:os";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type SettingStore = { get(key: string): string; set(key: string, value: string): void };
const accountKey = (prefix: string, accountId: string) => `${prefix}.${createHash("sha256").update(accountId).digest("hex").slice(0, 32)}`;
/** Compatibility contract: the device-wide setting every release before
 * per-account consent wrote. */
const LEGACY_ALWAYS_ALLOW_KEY = "localCommandsAlwaysAllow";

/** One stable id per signed-in account on this install. */
export function deviceIdFor(store: SettingStore, accountId: string): string {
  const key = accountKey("localCommandsDevice", accountId);
  const existing = store.get(key);
  if (UUID.test(existing)) return existing.toLowerCase();
  const created = randomUUID();
  store.set(key, created);
  return created;
}

/** Always allow is one person's consent for their own agents, so another
 * account signed in on this Mac never inherits it. A pre-upgrade device-wide
 * value has no owner, so no account adopts it: it is discarded and each
 * account is asked again once. */
export function alwaysAllowFor(store: SettingStore, accountId: string): boolean {
  const value = store.get(accountKey(LEGACY_ALWAYS_ALLOW_KEY, accountId));
  if (store.get(LEGACY_ALWAYS_ALLOW_KEY)) store.set(LEGACY_ALWAYS_ALLOW_KEY, "");
  return value === "true";
}

export function setAlwaysAllowFor(store: SettingStore, accountId: string, value: boolean): void {
  store.set(accountKey(LEGACY_ALWAYS_ALLOW_KEY, accountId), String(value));
}

/** A name the wire accepts: trimmed, 1..128 characters, no control characters. */
export function cleanDeviceName(value: string): string | undefined {
  // Control characters are exactly what the wire refuses in a device name.
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 128).trim();
  return cleaned || undefined;
}

type Run = (file: string, args: string[]) => Promise<string>;
const execText: Run = (file, args) => new Promise<string>((resolve, reject) =>
  execFile(file, args, { timeout: 2_000, encoding: "utf8" }, (error, stdout) => error ? reject(error) : resolve(stdout)));

/** The Mac's ComputerName (System Settings > General > Sharing), else its host name. Not editable in the app. */
export async function computerName(options: { platform?: NodeJS.Platform; run?: Run; host?: () => string } = {}): Promise<string> {
  const run = options.run ?? execText;
  if ((options.platform ?? process.platform) === "darwin") {
    const name = await run("/usr/sbin/scutil", ["--get", "ComputerName"]).then(cleanDeviceName, () => undefined);
    if (name) return name;
  }
  return cleanDeviceName((options.host ?? hostname)().replace(/\.local$/, "")) ?? "Mac";
}

/** Compatibility contract: the last name this install registered that a person chose (not a network host name). */
const DEVICE_NAME_KEY = "localCommandsDeviceName";
const hostKey = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");

/** This machine's network host names: its host name and any HostName set for it. Bonjour's `.local` name is left out:
 * macOS derives it from the ComputerName, so it never tells a person's rename from a network's. */
async function networkHostNames(options: NonNullable<Parameters<typeof computerName>[0]>): Promise<Set<string>> {
  const names = [(options.host ?? hostname)()];
  if ((options.platform ?? process.platform) === "darwin")
    names.push(await (options.run ?? execText)("/usr/sbin/scutil", ["--get", "HostName"]).catch(() => ""));
  return new Set(names.map(hostKey).filter(name => name && !name.endsWith(".local")));
}

/** The name this Mac registers. A name a person chose (computerName) is kept; this machine's own network host name
 * never replaces it, so a reboot that renames the machine to its host name leaves the device's name alone. Any other
 * name, dotted or not, is a person's rename. */
export async function deviceNameFor(store: SettingStore, options: Parameters<typeof computerName>[0] = {}): Promise<string> {
  const current = await computerName(options);
  if (!(await networkHostNames(options)).has(hostKey(current))) {
    if (store.get(DEVICE_NAME_KEY) !== current) store.set(DEVICE_NAME_KEY, current);
    return current;
  }
  return cleanDeviceName(store.get(DEVICE_NAME_KEY)) ?? current;
}

/** `name` as a computer accepts it from a device that asks to be added (RemoteDeviceNameSchema). */
export function pairingName(name: string): string {
  return [...name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()].slice(0, 64).join("").trim() || "Mac";
}

let platformUuid: Promise<string | null> | undefined;

/** Every install and channel on one Mac share this, so the Macs list can show
 * them as one machine. Hashed with the account: the hardware UUID never leaves
 * the Mac, and the value cannot link one person's accounts. */
export async function machineIdFor(accountId: string, options: { platform?: NodeJS.Platform; run?: Run } = {}): Promise<string | null> {
  if ((options.platform ?? process.platform) !== "darwin") return null;
  const read = () => (options.run ?? execText)("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"])
    .then(out => /"IOPlatformUUID"\s*=\s*"([0-9A-Fa-f-]{36})"/.exec(out)?.[1]?.toUpperCase() ?? null, () => null);
  // A failed read is retried at the next registration instead of being kept.
  const uuid = await (options.run ? read() : (platformUuid ??= read().then(value => { if (!value) platformUuid = undefined; return value; })));
  return uuid ? createHash("sha256").update(`zeros-machine-v1\0${accountId}\0${uuid}`).digest("hex") : null;
}
