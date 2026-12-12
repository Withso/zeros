import { MCP_SECRET_SENTINEL } from "../agents/mcp-registry";
import { mcpUrlQueryPairs } from "../agents/gateway/resource-headers";
import type { BackendCredentials } from "../agents/gateway/oauth-provider";
import type { McpSettingsServer } from "./schema";

/** Query parameter names treated as credentials when they sit in a server URL. Deliberately broad. */
const SECRET_PARAM_RE = /token|key|secret|auth|passw(?:or)?d/i;
/** The names an environment reference can carry (mcpSecretEnvAlias, header `${env:NAME}`). */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;

/** Values that leave the settings entry for the server's vault entry. Never logged or reported. */
export interface McpSealedValues {
  env: Record<string, string>;
  headers: Record<string, string>;
  query: Record<string, string>;
}

export interface McpSealedKey {
  kind: "env" | "header" | "url";
  /** The variable, header or query parameter name; "userinfo" for credentials before the host. */
  key: string;
}

export interface McpImportSealing {
  /** The entry as zeros.db stores it: every moved value is the `${zeros.secret}` marker. */
  server: McpSettingsServer;
  values: McpSealedValues;
  moved: McpSealedKey[];
  /** Keys whose value cannot move as written; the server keeps waiting in its settings file. */
  refused: Array<McpSealedKey & { reason: string }>;
}

function hasMarker(values: Record<string, string> | undefined): boolean {
  return Object.values(values ?? {}).includes(MCP_SECRET_SENTINEL);
}

function decoded(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * A key typed straight into a This computer server's settings moves to the vault during the import: every literal
 * env and header value (as Customize seals them on save), credentials before the host, and query parameters whose
 * names look like credentials. The entry keeps the marker in their place. Credentials before the host become a
 * Basic Authorization header, which is how HTTP clients send them. A remote server without its own sign-in that
 * now has sealed headers is fronted by the gateway (auth "header"), as a Customize save does.
 *
 * A command server whose values still live in the Keychain (markers without a credential_id) keeps the earlier
 * rule: the vault cannot hold those values, so its literal values stay where the store allows them.
 */
export function sealImportedServer(s: McpSettingsServer): McpImportSealing {
  const values: McpSealedValues = { env: {}, headers: {}, query: {} };
  const moved: McpSealedKey[] = [];
  const refused: McpImportSealing["refused"] = [];
  const remote = s.transport !== "stdio" ? s : null;
  const gatewayAuth = remote?.auth === "oauth" || remote?.auth === "header";
  const keychain = !s.credential_id && !gatewayAuth && (hasMarker(s.env) || hasMarker(remote?.headers));

  let url: URL | null = null;
  if (remote) {
    try {
      url = new URL(remote.url);
    } catch {
      url = null; // nothing to read a credential from; the server fails to connect as it does today
    }
  }
  const userinfo = !!url && (url.username !== "" || url.password !== "");
  const params = url ? mcpUrlQueryPairs(url).filter((pair) => SECRET_PARAM_RE.test(pair.name) && pair.value !== "" && pair.value !== MCP_SECRET_SENTINEL) : [];

  if (keychain) {
    if (userinfo) refused.push({ kind: "url", key: "userinfo", reason: "is part of the URL; save the server once in Customize first" });
    for (const pair of params) refused.push({ kind: "url", key: pair.name, reason: "is part of the URL; save the server once in Customize first" });
    return { server: s, values, moved, refused };
  }

  const env = { ...s.env };
  for (const [name, value] of Object.entries(s.env ?? {})) {
    if (value === MCP_SECRET_SENTINEL) continue;
    if (!ENV_NAME_RE.test(name) || value.includes("\0")) {
      refused.push({ kind: "env", key: name, reason: "can't be stored securely as written; rename it or fix its value" });
      continue;
    }
    env[name] = MCP_SECRET_SENTINEL;
    values.env[name] = value;
    moved.push({ kind: "env", key: name });
  }
  if (!remote) {
    return { server: { ...s, ...(s.env ? { env } : {}) }, values, moved, refused };
  }

  const headers = { ...remote.headers };
  for (const [name, value] of Object.entries(remote.headers ?? {})) {
    if (value === MCP_SECRET_SENTINEL) continue;
    if (!HEADER_NAME_RE.test(name) || /[\r\n\0]/.test(value)) {
      refused.push({ kind: "header", key: name, reason: "can't be stored securely as written; fix its name or value" });
      continue;
    }
    headers[name] = MCP_SECRET_SENTINEL;
    values.headers[name] = value;
    moved.push({ kind: "header", key: name });
  }

  let nextUrl = remote.url;
  if (url && (userinfo || params.length)) {
    if (userinfo) {
      const brokered = remote.auth === "header" ? (remote.header_names ?? [remote.header_name || "Authorization"]) : [];
      const taken = remote.auth === "oauth" || [...Object.keys(headers), ...brokered].some((name) => name.toLowerCase() === "authorization");
      if (taken) refused.push({ kind: "url", key: "userinfo", reason: "is part of the URL, and the server already signs in another way" });
      else {
        headers.Authorization = MCP_SECRET_SENTINEL;
        values.headers.Authorization = `Basic ${Buffer.from(`${decoded(url.username)}:${decoded(url.password)}`).toString("base64")}`;
        moved.push({ kind: "url", key: "userinfo" });
      }
      url.username = "";
      url.password = "";
    }
    const seen = new Set<string>();
    const repeated = new Set(params.filter((pair) => (seen.has(pair.name) ? true : (seen.add(pair.name), false))).map((pair) => pair.name));
    const sealed = new Set<string>();
    for (const pair of params) {
      if (sealed.has(pair.name) || refused.some((r) => r.kind === "url" && r.key === pair.name)) continue;
      // The OAuth resource is the URL; a marker in it would change what the sign-in is bound to.
      if (remote.auth === "oauth") refused.push({ kind: "url", key: pair.name, reason: "is part of the URL of a server that signs in with OAuth" });
      else if (repeated.has(pair.name)) refused.push({ kind: "url", key: pair.name, reason: "appears more than once in the URL" });
      else {
        sealed.add(pair.name);
        values.query[pair.name] = pair.value;
        moved.push({ kind: "url", key: pair.name });
      }
    }
    if (sealed.size)
      url.search = mcpUrlQueryPairs(url)
        .map((pair) => (sealed.has(pair.name) ? `${pair.raw.slice(0, pair.raw.indexOf("="))}=${MCP_SECRET_SENTINEL}` : pair.raw))
        .join("&");
    nextUrl = url.toString();
  }

  const sealedHeaders = Object.keys(headers).length > 0;
  const server: McpSettingsServer = {
    ...remote,
    url: nextUrl,
    ...(remote.env ? { env } : {}),
    ...(remote.headers || sealedHeaders ? { headers } : {}),
  };
  // A server without its own sign-in sends sealed headers only through the gateway, as a Customize save sets it up.
  if ((remote.auth ?? "none") === "none" && sealedHeaders && Object.values(headers).includes(MCP_SECRET_SENTINEL)) {
    const { header_name: _unused, ...rest } = server as typeof remote;
    return {
      server: { ...rest, auth: "header", header_names: Object.keys(headers) },
      values,
      moved,
      refused,
    };
  }
  return { server, values, moved, refused };
}

function hasValues(values: McpSealedValues): boolean {
  return Object.keys(values.env).length + Object.keys(values.headers).length + Object.keys(values.query).length > 0;
}

/** The vault entry after the move: the server's existing entry with the moved values on top. A value typed into
 *  the settings file is what the server runs with today, so it wins over an older saved value of the same name. */
export function withSealedValues(entry: BackendCredentials | undefined, values: McpSealedValues): BackendCredentials | undefined {
  if (!hasValues(values)) return entry;
  const next: BackendCredentials = structuredClone(entry ?? {});
  if (Object.keys(values.env).length) next.env = { ...next.env, ...values.env };
  if (Object.keys(values.headers).length) {
    const names = new Set(Object.keys(values.headers).map((name) => name.toLowerCase()));
    next.headers = {
      ...Object.fromEntries(Object.entries(next.headers ?? {}).filter(([name]) => !names.has(name.toLowerCase()))),
      ...values.headers,
    };
    if (next.header && names.has(next.header.name.toLowerCase())) delete next.header;
  }
  if (Object.keys(values.query).length) next.query = { ...next.query, ...values.query };
  return next;
}

export function sealedValuesPresent(values: McpSealedValues | undefined): values is McpSealedValues {
  return !!values && hasValues(values);
}
