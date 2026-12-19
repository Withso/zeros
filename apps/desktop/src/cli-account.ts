import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { WorkOSDesktopClient, type WorkOSDesktopSession } from "../electron/workos-desktop-client";
import { PREVIEW_DESKTOP_CLIENT_ID as clientId, PREVIEW_WEB_CLIENT_ID, previewControlPlaneBase } from "../electron/dev-workos-auth-policy";
import { accountVault, hiddenLine } from "./cli-vault";

const workos = "https://api.workos.com/user_management";
const audience = "https://dev-api.zeros.build";
const usage = "Usage: zeros login|whoami|logout --preview zd-<id>/<lease>";
const device = z.object({
  device_code: z.string().min(16).max(1024),
  user_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  verification_uri: z.string().regex(/^https:\/\/[a-z0-9-]+\.authkit\.app\/device$/),
  expires_in: z.int().positive().max(900), interval: z.int().positive().max(60).default(5),
});
const session = z.object({
  accessToken: z.string().min(1).max(65536), refreshToken: z.string().min(1).max(65536),
  providerSubject: z.string().min(1), sessionId: z.string().min(1), expiresAt: z.int().positive(),
});
const saved = z.strictObject({ account: z.string().uuid(), session });
export type CliAccountDependencies = {
  home?: string; secret?: typeof hiddenLine; out?: (line: string) => void;
  send?: (url: string, init: RequestInit) => Promise<Response>;
  client?: Pick<WorkOSDesktopClient, "verifyIssuedSession" | "refresh">;
  wait?: (ms: number) => Promise<void>; now?: () => number;
};
class Refused extends Error {}

async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > 1024 * 1024) throw new Error();
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally { await reader.cancel().catch(() => {}); }
}

export type VerifiedCliAccount = {
  accountId: string;
  base: string;
  agentRequest?(action: "approve" | "turn" | "revoke", input: unknown, signal?: AbortSignal): Promise<unknown>;
  editor(workspaceId: string, connect: boolean, signal?: AbortSignal): Promise<unknown>;
  mirrorRecord(key: string): { exists(): boolean; read(): unknown; write(record: unknown): void; release(): void };
  expiresAt: number;
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; data: unknown }>;
  relay(action: "reserve" | "ticket" | "remove", body: unknown): Promise<{ status: number; data: unknown }>;
};

export async function runCliAccount(args: readonly string[], deps: CliAccountDependencies = {},
  onVerified?: (account: VerifiedCliAccount) => Promise<number>) {
  const [command, flag, lease] = args;
  const out = deps.out ?? console.log;
  if (args.length === 2 && flag === "--help") { out(usage); return 0; }
  if (args.length !== 3 || !command || !["login", "whoami", "logout"].includes(command) ||
    flag !== "--preview" || !lease || !/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})\/[0-9a-f]{12}$/.test(lease)) {
    out(usage);
    return 2;
  }
  const base = previewControlPlaneBase(new URL(audience + "/p/" + lease));
  if (!base) return 2;
  const send = deps.send ?? fetch;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? sleep;
  const secret = deps.secret ?? hiddenLine;
  const request = (url: string, init: RequestInit) => {
    const options: RequestInit & { cache: "no-store" } = {
      ...init, redirect: "error", credentials: "omit", cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(15_000),
    };
    return send(url, options);
  };
  const client = deps.client ?? new WorkOSDesktopClient({
    config: { clientId, issuer: workos + "/" + PREVIEW_WEB_CLIENT_ID, audience,
      jwksUrl: "https://api.workos.com/sso/jwks/" + PREVIEW_WEB_CLIENT_ID },
    fetch: (input, init) => request(String(input), init ?? {}),
  });
  const identify = async (access: string) => {
    const reply = await request(base + "/v1/me", { headers: { authorization: "Bearer " + access } });
    if (!reply.ok) throw new Refused("Zeros Dev did not confirm this account.");
    return z.object({ user: z.object({ id: z.string().uuid() }) }).parse(await json(reply)).user.id;
  };
  const revoke = async (access: string) => {
    const reply = await request(base + "/v1/auth/sessions/end-current", {
      method: "POST", headers: { authorization: "Bearer " + access },
    });
    if (reply.status !== 204) throw new Refused("Could not confirm sign-out. Retry logout.");
  };
  async function login(): Promise<{ verified: WorkOSDesktopSession; expired: () => boolean }> {
    const elapsed = deps.now ?? (() => performance.now());
    const initiated = elapsed();
    const reply = await request(workos + "/authorize/device", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_id: clientId }),
    });
    if (!reply.ok) throw new Refused("Could not start sign-in.");
    const grant = device.parse(await json(reply));
    const deadline = initiated + grant.expires_in * 1000;
    let interval = grant.interval * 1000;
    out(`Open ${grant.verification_uri} on a trusted device and enter ${grant.user_code}. Keep the code private.`);
    while (elapsed() + interval < deadline) {
      await wait(interval);
      if (elapsed() >= deadline) break;
      const poll = await request(workos + "/authenticate", {
        method: "POST", body: new URLSearchParams({
          client_id: clientId, grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: grant.device_code,
        }),
      });
      const body = await json(poll);
      if (poll.ok) return { verified: await client.verifyIssuedSession(body), expired: () => elapsed() >= deadline };
      if (poll.status !== 400) throw new Refused("Device sign-in unavailable.");
      const error = z.object({ error: z.string() }).parse(body).error;
      if (error === "slow_down") interval += 5000;
      else if (error !== "authorization_pending") throw new Refused("Device sign-in declined or expired.");
    }
    throw new Refused("Device code expired. Run login again.");
  }

  try {
    const vault = accountVault(deps.home ?? homedir(), lease.replace("/", "-"));
    try {
      if (command === "login") {
        if (vault.exists()) throw new Refused("A CLI login already exists. Run whoami or logout first.");
        const phrase = await secret("Choose a CLI unlock phrase (12 or more characters): ");
        if (phrase.length < 12 || phrase.length > 1024 || phrase !== await secret("Confirm the phrase: "))
          throw new Refused("Unlock phrases must match and be 12 to 1024 characters.");
        const { verified, expired } = await login();
        try {
          const account = await identify(verified.accessToken);
          if (expired() || verified.expiresAt <= now()) throw new Refused("Device code expired. Run login again.");
          vault.save(phrase, saved.parse({ account, session: verified }));
        } catch (error) {
          await revoke(verified.accessToken).catch(() => {});
          throw error;
        }
        out("Signed in to Zeros Dev.");
        return 0;
      }
      if (!vault.exists()) throw new Refused("Signed out. Run zeros login first.");
      const phrase = await secret("CLI unlock phrase: ");
      const record = saved.parse(vault.open(phrase));
      if (record.session.expiresAt <= now() + 30_000) {
        const prior = record.session;
        const next = await client.refresh({ refreshToken: prior.refreshToken, expectedSubject: prior.providerSubject,
          expectedSessionId: prior.sessionId });
        if (next.status === "terminal") {
          vault.remove();
          throw new Refused("Login expired. Run zeros login again.");
        }
        if (next.status !== "active") {
          // WorkOS can rotate the refresh token even if verification is
          // temporarily unavailable. Keep the original account binding.
          if (next.replacementRefreshToken) {
            prior.refreshToken = next.replacementRefreshToken;
            vault.save(phrase, saved.parse(record));
          }
          throw new Refused("Unable to refresh this login. Retry later.");
        }
        record.session = session.parse(next.session);
        vault.save(phrase, record);
      }
      if (command === "logout") {
        await revoke(record.session.accessToken);
        vault.remove();
        out("Signed out of Zeros Dev.");
        return 0;
      }
      const id = await identify(record.session.accessToken);
      if (id !== record.account) throw new Refused("Account changed. Sign out before continuing.");
      if (onVerified) {
        const { accessToken, expiresAt } = record.session;
        // Release the login lock before the caller starts a long-lived mirror.
        // A disconnect or logout in another process needs the same vault.
        return onVerified({
          accountId: id,
          expiresAt,
          base,
          async agentRequest(action, input, signal) {
            if (!["approve", "turn", "revoke"].includes(action) || now() >= expiresAt - 10_000) throw new Error("Unavailable");
            const timeout = AbortSignal.timeout(action === "turn" ? 85_000 : 15_000);
            const reply = await request(base + "/v1/remote-agent/" + action, {
              method: "POST", body: JSON.stringify(input),
              headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
              signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
            if (!reply.ok || reply.redirected) { await reply.body?.cancel(); throw new Error("Unavailable"); }
            return json(reply);
          },
          async editor(workspaceId, connect, signal) {
            if (!z.uuid().safeParse(workspaceId).success || now() >= expiresAt - 10_000) throw new Error("Unavailable");
            const path = "/v1/cloud-v2/workspaces/" + workspaceId;
            const reply = await request(base + path + (connect ? "/connect?wakePolicy=explicit" : ""), {
              ...(signal && { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }),
              ...(connect ? { method: "POST", body: JSON.stringify({ wake: false }) } : { method: "GET" }),
              headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
            });
            if (!reply.ok) { await reply.body?.cancel(); throw new Error("Unavailable"); }
            return json(reply);
          },
          mirrorRecord(key) {
            const storage = accountVault(deps.home ?? homedir(), lease.replace("/", "-"), key);
            return {
              exists: storage.exists,
              read: () => storage.open(phrase),
              write: data => storage.save(phrase, data),
              release: storage.release,
            };
          },
          async post(path, body, headers) {
            if (now() >= expiresAt || !/^\/v1\/cloud-v2\/workspaces\/[a-f0-9-]{36}\/sync\/(?:grant|device(?:\/disconnect)?)$/.test(path))
              throw new Error("Invalid Cloud request");
            const reply = await request(base + path, {
              method: "POST", body: JSON.stringify(body),
              headers: { ...headers, authorization: "Bearer " + accessToken, "content-type": "application/json" },
            });
            // Only success payloads are JSON contracts. Preserve proxy and
            // authorization status even when the error body is HTML or empty.
            if (reply.status !== 200) {
              await reply.body?.cancel().catch(() => {});
              return { status: reply.status, data: null };
            }
            return { status: reply.status, data: await json(reply) };
          },
          async relay(action, body) {
            if (!["reserve", "ticket", "remove"].includes(action) || now() >= expiresAt - 10_000) throw new Error("Unavailable");
            const reply = await request(base + "/v1/remote-hosts/relay/" + action, {
              method: "POST", body: JSON.stringify(body),
              headers: { authorization: "Bearer " + accessToken, "content-type": "application/json" },
            });
            if (reply.status !== 200 || reply.redirected) {
              await reply.body?.cancel().catch(() => {});
              return { status: reply.status, data: null };
            }
            return { status: reply.status, data: await json(reply) };
          },
        });
      }
      out("Zeros Dev account " + id);
      return 0;
    } finally { vault.release(); }
  } catch (error) {
    out(error instanceof Refused ? error.message : "Could not verify the CLI login. Check the preview, terminal and unlock phrase.");
    return 1;
  }
}
