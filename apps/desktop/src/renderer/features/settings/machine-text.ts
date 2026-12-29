export const OTHER = "the other computer";
export function machineName(name: string) {
  return Array.from(name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim()).slice(0, 64).join("").trim() || OTHER;
}

/** Why an offline computer can't be connected or changed. */
export const MACHINE_OFFLINE = "Run zeros connect on that computer first.";

/** Zeros heard from it so lately that it is still running. */
const ONLINE_MS = 10 * 60_000;
const ago = new Intl.RelativeTimeFormat("en");
/** `online`: what Zeros says itself, where it does. */
export function lastSeen(at: string | null, online?: boolean) {
  if (online) return " · Online";
  if (!at) return "";
  return " · " + lastSeenText(Date.parse(at), online);
}

export function lastSeenText(at: number, online: boolean | undefined) {
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000)), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (online === undefined && minutes * 60_000 < ONLINE_MS) return "Online";
  return "Last seen " + (days ? ago.format(-days, "day") : hours ? ago.format(-hours, "hour") : ago.format(-Math.max(minutes, 1), "minute"));
}
