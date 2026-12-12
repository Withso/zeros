import type { BackendCredentials } from "./oauth-provider";

const SECRET = "${zeros.secret}";
/** Only explicitly configured variables participate. Ambient process secrets
 * are never expanded into a remote server's headers. */
export function mcpResourceHeaders(config: { env?: Record<string, string>; headers?: Record<string, string> }, saved: BackendCredentials = {}, changes: { env?: Record<string, string | null>; headers?: Record<string, string | null> } = {}): Record<string, string> {
  const valueFor = (field: "env" | "headers", name: string, value: string): string => {
    if (value !== SECRET) return value;
    const updates = changes[field] ?? {};
    const prior = field === "env" ? saved.env ?? {} : { ...(saved.header ? { [saved.header.name]: saved.header.value } : {}), ...saved.headers };
    const matching = (key: string) => field === "env" ? key === name : key.toLowerCase() === name.toLowerCase();
    const update = Object.entries(updates).find(([key]) => matching(key));
    const selected = update ? update[1] : Object.entries(prior).find(([key]) => matching(key))?.[1];
    if (typeof selected !== "string") throw new Error("A saved MCP value is missing. Edit the server to restore it.");
    return selected;
  };
  const env = Object.fromEntries(Object.entries(config.env ?? {}).map(([name, value]) => [name, valueFor("env", name, value)]));
  return Object.fromEntries(Object.entries(config.headers ?? {}).map(([name, value]) => {
    const resolved = valueFor("headers", name, value).replace(/\$\{(?:env[:.])?([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, key: string) => {
      if (env[key] === undefined) throw new Error("A header references an undefined MCP variable.");
      return env[key];
    });
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/.test(name) || /[\r\n\0]/.test(resolved)) throw new Error("Invalid MCP header.");
    return [name, resolved];
  }));
}

/** A `${VAR}` or `${env:VAR}` reference, as headers and agents expand them. */
const ENV_REFERENCE_RE = /\$\{(?:env[:.])?([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** The variables a value refers to when it holds no literal secret: only references, optionally after an auth
 *  scheme word (`Bearer ${GITHUB_TOKEN}`, `${TOKEN}`). Null for any other value. */
export function mcpReferenceOnlyNames(value: string): string[] | null {
  const names = [...value.matchAll(ENV_REFERENCE_RE)].map((match) => match[1]!);
  if (!names.length) return null;
  return /^(?:[A-Za-z][A-Za-z-]{0,31} +)?$/.test(value.replace(ENV_REFERENCE_RE, "")) ? names : null;
}

interface QueryPair {
  raw: string;
  name: string;
  value: string;
}

function decodeQueryPart(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return value;
  }
}

/** The query of `url` as written, pair by pair, with each name and value decoded. */
export function mcpUrlQueryPairs(url: URL): QueryPair[] {
  return url.search
    .slice(1)
    .split("&")
    .filter(Boolean)
    .map((raw) => {
      const at = raw.indexOf("=");
      return at < 0
        ? { raw, name: decodeQueryPart(raw), value: "" }
        : { raw, name: decodeQueryPart(raw.slice(0, at)), value: decodeQueryPart(raw.slice(at + 1)) };
    });
}

/** True when a query parameter of the URL carries the marker instead of its value. */
export function mcpUrlHasSealedParams(raw: string): boolean {
  try {
    return mcpUrlQueryPairs(new URL(raw)).some((pair) => pair.value === SECRET);
  } catch {
    return false;
  }
}

/** The URL to connect to: each marked query parameter gets its saved value. Only the gateway and the
 *  connection check call this, right before connecting; the result is never stored or logged. */
export function resolveMcpUrl(raw: string, saved: BackendCredentials = {}): string {
  if (!mcpUrlHasSealedParams(raw)) return raw;
  const url = new URL(raw);
  url.search = mcpUrlQueryPairs(url)
    .map((pair) => {
      if (pair.value !== SECRET) return pair.raw;
      const value = saved.query?.[pair.name];
      if (typeof value !== "string") throw new Error("A saved MCP value is missing. Edit the server to restore it.");
      // Saved as written in the URL, still encoded; only a separator that would split the pair is escaped.
      return `${pair.raw.slice(0, pair.raw.indexOf("="))}=${value.replace(/[&#]/g, encodeURIComponent)}`;
    })
    .join("&");
  return url.toString();
}
