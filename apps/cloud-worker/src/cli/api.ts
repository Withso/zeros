import type { CliIo } from "./zeros";

export const EXIT = { ok: 0, runtime: 1, usage: 2, auth: 3, server: 4 } as const;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

export class CliError extends Error {
  constructor(readonly exit: number, message: string, readonly status?: number, readonly code?: string) { super(message); }
}

export interface Api { request(method: "GET" | "POST", path: string, options?: { signal?: AbortSignal; query?: Record<string, string>; body?: unknown; headers?: Record<string, string> }): Promise<unknown> }

function credentialSource(env: CliIo["env"]): { base: URL; credential: string } {
  const credential = env.ZEROS_API_KEY || env.ZEROS_API_TOKEN, raw = env.ZEROS_API_URL;
  if (!raw || !credential) {
    throw new CliError(EXIT.auth, env.ZEROS_API_KEY && !raw
      ? "ZEROS_API_URL is not set. Set it to your Zeros API base to use ZEROS_API_KEY."
      : "Zeros API access is not enabled for this workspace. An organization member can turn on \"Workspace API access\" in Settings → General for new workspaces, or set ZEROS_API_KEY and ZEROS_API_URL.");
  }
  let base: URL;
  try { base = new URL(raw); } catch { throw new CliError(EXIT.usage, "ZEROS_API_URL is not a valid URL."); }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname);
  if (base.protocol !== "https:" && !(base.protocol === "http:" && loopback)) throw new CliError(EXIT.usage, "ZEROS_API_URL must use https.");
  if (base.username || base.password || base.search || base.hash) throw new CliError(EXIT.usage, "ZEROS_API_URL must be a plain base URL.");
  return { base, credential };
}

export function createApi(io: Pick<CliIo, "env" | "now" | "fetch" | "stderr">, debug: boolean, scrub: (text: string) => string,
  guard?: (write: boolean) => void): Api {
  const { base, credential } = credentialSource(io.env);
  const session = io.env.ZEROS_SESSION_ID;
  return {
    async request(method, path, options = {}) {
      const url = new URL(base.href.replace(/\/+$/, "") + path);
      for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
      guard?.(method === "POST");
      const started = (io.now ?? Date.now)();
      let response: Response;
      try {
        response = await (io.fetch ?? fetch)(url, {
          method, redirect: "error", signal: options.signal
            ? AbortSignal.any([options.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]) : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          headers: { Authorization: `Bearer ${credential}`, Accept: "application/json", "User-Agent": "zeros-cloud-cli/1",
            ...(session ? { "X-Zeros-Session-Id": session } : {}), ...(options.body === undefined ? {} : { "Content-Type": "application/json" }), ...options.headers },
          ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
      } catch {
        if (debug) io.stderr(`${method} ${url.pathname}${url.search} failed\n`);
        throw new CliError(EXIT.server, "The Zeros API could not be reached.");
      }
      if (debug) io.stderr(scrub(`${method} ${url.pathname}${url.search} ${response.status} ${(io.now ?? Date.now)() - started}ms\n`));
      const raw = await bounded(response);
      guard?.(false);
      let body: unknown;
      try { body = raw ? JSON.parse(raw) : undefined; } catch { body = undefined; }
      if (response.ok) return body;
      const error = (body as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
      const detail = typeof error?.message === "string" && error.message ? error.message : `The Zeros API answered ${response.status}.`;
      const code = typeof error?.code === "string" ? ` (${error.code})` : "";
      const exit = response.status === 401 || response.status === 403 ? EXIT.auth : response.status >= 500 ? EXIT.server : EXIT.runtime;
      throw new CliError(exit, scrub(detail + code), response.status, typeof error?.code === "string" ? error.code : undefined);
    },
  };
}

async function bounded(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    bytes += next.value.byteLength;
    if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel().catch(() => {}); throw new CliError(EXIT.server, "The Zeros API response was too large."); }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
