/** True for loopback / local-dev hostnames: `localhost` (and
 *  `*.localhost` per RFC 6761), the IPv4 loopback block 127.0.0.0/8,
 *  IPv6 `::1`, and the unspecified `0.0.0.0` dev servers bind to.
 *  Private LAN ranges are not loopback. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "0.0.0.0" || h === "::1") return true;
  const match = h.match(/^127(?:\.(\d{1,3})){3}$/);
  if (!match) return false;
  return h.split(".").every((octet) => Number(octet) <= 255);
}

/** True when `url` is an http(s) URL whose host is loopback/local-dev. */
export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}
