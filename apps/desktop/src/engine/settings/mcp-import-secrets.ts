import { MCP_SECRET_SENTINEL } from "../agents/mcp-registry";
import { mcpReferenceOnlyNames, mcpUrlQueryPairs } from "../agents/gateway/resource-headers";
import type { BackendCredentials } from "../agents/gateway/oauth-provider";
import type { McpSettingsServer } from "./schema";

/** Name parts (split on `_`, `-`, `.` and camelCase) that mark a URL query parameter as a credential. */
const SECRET_PARAM_PARTS = new Set([
  "token",
  "key",
  "apikey",
  "secret",
  "authorization",
  "password",
  "passwd",
  "pwd",
  "sig",
  "signature",
  "accesstoken",
  "authtoken",
  "apitoken",
  "clientsecret",
]);

/** True when a query parameter name holds a credential part as a whole word: `api_key`, `accessToken`, `X-Auth`,
 *  `sig`; never `author`, `keyword` or `monkey`. `auth` counts only as the last part, so `auth_mode` is a setting. */
export function isSecretQueryParamName(name: string): boolean {
  const parts = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[_\-.\s]+/)
    .filter(Boolean);
  return parts.some((part) => SECRET_PARAM_PARTS.has(part)) || parts.at(-1) === "auth";
}

/** A URL `new URL` cannot read, checked as text: credentials before the host or a credential-named parameter. */
function unreadableUrlSecrets(raw: string): McpSealedKey[] {
  const found: McpSealedKey[] = [];
  if (/^[^:/?#]*:\/\/[^/?#]*@/.test(raw)) found.push({ kind: "url", key: "userinfo" });
  const query = raw.split("#", 1)[0]!.split("?").slice(1).join("?");
  for (const part of query.split("&")) {
    const at = part.indexOf("=");
    if (at <= 0 || at === part.length - 1) continue;
    const name = decoded(part.slice(0, at));
    if (part.slice(at + 1) !== MCP_SECRET_SENTINEL && isSecretQueryParamName(name) && !found.some((key) => key.key === name))
      found.push({ kind: "url", key: name });
  }
  return found;
}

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
      // Nothing to move a credential out of; a URL that seems to hold one is refused rather than saved as text.
      for (const key of unreadableUrlSecrets(remote.url))
        refused.push({ ...key, reason: "is part of a URL that can't be read; fix the URL" });
      if (refused.length) return { server: s, values, moved, refused };
      url = null; // the server fails to connect as it does today
    }
  }
  const userinfo = !!url && (url.username !== "" || url.password !== "");
  const params = url ? mcpUrlQueryPairs(url).filter((pair) => isSecretQueryParamName(pair.name) && pair.value !== "" && pair.value !== MCP_SECRET_SENTINEL) : [];

  if (keychain) {
    if (userinfo) refused.push({ kind: "url", key: "userinfo", reason: "is part of the URL; save the server once in Customize first" });
    for (const pair of params) refused.push({ kind: "url", key: pair.name, reason: "is part of the URL; save the server once in Customize first" });
    return { server: s, values, moved, refused };
  }

  const env = { ...s.env };
  for (const [name, value] of Object.entries(s.env ?? {})) {
    // Only references to variables: nothing secret to move, and the agent expands them as before.
    if (value === MCP_SECRET_SENTINEL || mcpReferenceOnlyNames(value)) continue;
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
  /** Headers left as written because they only refer to variables. */
  const references = new Map<string, string[]>();
  for (const [name, value] of Object.entries(remote.headers ?? {})) {
    if (value === MCP_SECRET_SENTINEL) continue;
    const referenced = mcpReferenceOnlyNames(value);
    if (referenced) {
      references.set(name, referenced);
      continue;
    }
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
        // As written, still encoded, so the URL the gateway opens is byte-for-byte the one in the file.
        values.query[pair.name] = pair.raw.slice(pair.raw.indexOf("=") + 1);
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
  const markedHeaders = Object.values(headers).includes(MCP_SECRET_SENTINEL);
  // Once the gateway fronts the server, it expands a header's references only from the server's own variables,
  // not from the agent's environment as before.
  if ((remote.auth ?? "none") === "none" && (markedHeaders || Object.keys(values.query).length > 0))
    for (const [name, referenced] of references)
      if (referenced.some((variable) => !(variable in (remote.env ?? {}))))
        refused.push({ kind: "header", key: name, reason: "refers to a variable the server doesn't set; add it to the server's env" });
  // A server without its own sign-in sends sealed headers only through the gateway, as a Customize save sets it up.
  if ((remote.auth ?? "none") === "none" && sealedHeaders && markedHeaders) {
    const { header_name: _unused, ...rest } = server as typeof remote;
    return {
      server: { ...rest, auth: "header", header_names: Object.keys(headers).filter((name) => headers[name] === MCP_SECRET_SENTINEL) },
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
