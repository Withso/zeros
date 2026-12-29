/** True for loopback / local-dev hostnames: `localhost` (and
 *  `*.localhost` per RFC 6761), the IPv4 loopback block 127.0.0.0/8,
 *  IPv6 `::1`, and the unspecified `0.0.0.0` and `::` dev servers bind to,
 *  also written as IPv4 inside IPv6. Private LAN ranges are not loopback. */
export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "0.0.0.0" || h === "::" || h === "::1") return true;
  // How a URL writes ::ffff:127.0.0.1 and ::ffff:0.0.0.0.
  if (/^::ffff:(?:7f[0-9a-f]{2}:[0-9a-f]{1,4}|0:0)$/.test(h)) return true;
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
