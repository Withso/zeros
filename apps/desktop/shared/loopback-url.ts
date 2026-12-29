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

/** Also the other ways to write an address that ends up on this computer: `::`, and IPv4 inside IPv6. For workspaces
 *  that run elsewhere, whose pages must never be this computer's. Local goes by the names above alone. */
export function leadsToThisComputer(url: string): boolean {
  if (isLoopbackUrl(url)) return true;
  try {
    const { protocol, hostname } = new URL(url);
    // A URL writes ::ffff:127.0.0.1 and ::ffff:0.0.0.0 like this.
    return /^https?:$/.test(protocol) && /^\[::(?:ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0))?\]$/.test(hostname);
  } catch {
    return false;
  }
}
