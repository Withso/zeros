// The address bar at rest: the page's host bright and the rest of the address
// dim, with no http:// or https://. Clicking into the field shows (and selects)
// the full address for editing.

/** Host and path of an http(s) address as shown at rest, or null when the
 * address should show as typed (anything else, or text that isn't a URL). */
export function browserAddressParts(
  address: string,
): { host: string; path: string } | null {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.host || url.username || url.password) return null;
  const rest = `${url.pathname}${url.search}${url.hash}`;
  return { host: url.host, path: rest === "/" ? "" : rest };
}

/** Drawn over the address input while it isn't being edited. The input keeps
 * the full address (for copy, assistive tech and the next edit); this only
 * paints it. */
export function BrowserAddressAtRest({
  parts,
}: {
  parts: { host: string; path: string };
}) {
  return (
    <span
      aria-hidden="true"
      data-browser-address-at-rest=""
      className="pointer-events-none absolute inset-0 flex min-w-0 items-center overflow-hidden text-xs leading-4.5 whitespace-nowrap"
    >
      {/* The path gives way first; a host too long for the field truncates. */}
      <span className="text-fg1 min-w-0 shrink truncate">{parts.host}</span>
      <span className="text-fg3 min-w-0 shrink-[100] truncate">{parts.path}</span>
    </span>
  );
}
