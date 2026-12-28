import { randomUUID } from "node:crypto";
import { computerName, machineIdFor } from "../electron/local-commands/device-identity";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { WorkOSDesktopClient, type WorkOSDesktopSession } from "../electron/workos-desktop-client";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../electron/dev-workos-auth-policy";
import { FILE_LINK_STATUS_FEATURE } from "@zeros/protocol/cloud-v2-file-links";
import { CLIENT_TOKEN_ROLLOVER_FEATURE } from "@zeros/protocol/cloud-v2-relay";
import { retryAfterMs } from "@zeros/protocol/workspace-sync";
import {
  accountVault, CliLoginBusyError, CliVaultBusyError, hiddenLine, loadStoredVaultKey, openAccountVault, removeVaultKey, storedVaultKey,
  storeVaultKey, VAULT_KEY_PROTECTION, vaultRoot, type VaultUnlock,
} from "./cli-vault";
import { SealedKeyStoreError, type SealedKeyStoreDeps } from "./engine/host/sealed-key-store";
import { rememberPreview } from "./cli-last-preview";
import { atPlace, builtPlace, isPlace, placeBase, SERVER_TITLE, wordsHere } from "./cli-place";
import { askByKey, type PreviewCalls } from "./cli-machine-pass";
import { readMachineIdentity } from "./cli-machine-store";
import { SERVICE_EXIT } from "./engine/host/service-exit";
import { unlockExitCode } from "./engine/host/unlock-cli";

const auth = builtPlace?.auth ?? { clientId: PREVIEW_DESKTOP_CLIENT_ID, issuer: "https://api.workos.com/user_management/" + PREVIEW_WEB_CLIENT_ID,
  jwksUrl: "https://api.workos.com/sso/jwks/" + PREVIEW_WEB_CLIENT_ID, audience: "https://dev-api.zeros.build" }, { clientId } = auth;
/** Production signs in at an address of its own. */
const workos = auth.issuer.slice(0, auth.issuer.lastIndexOf("/"));
/** Where a person enters the code. Production has a page of its own for it. */
const codePage = builtPlace?.place === "production" ? /^https:\/\/auth\.zeros\.build\/device$/ : /^https:\/\/[a-z0-9-]+\.authkit\.app\/device$/;
const usage = wordsHere(["Usage: zeros login|whoami|logout --preview zd-<id>/<lease>",
  "       zeros whoami --preview zd-<id>/<lease> --stored-unlock",
  "       zeros login unlock-key store|status|remove --preview zd-<id>/<lease> [--without-phrase with remove]"].join("\n"));
const device = z.object({
  device_code: z.string().min(16).max(1024),
  user_code: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/),
  verification_uri: z.string().regex(codePage),
  expires_in: z.int().positive().max(900), interval: z.int().positive().max(60).default(5),
});
const session = z.object({
  accessToken: z.string().min(1).max(65536), refreshToken: z.string().min(1).max(65536),
  providerSubject: z.string().min(1), sessionId: z.string().min(1), expiresAt: z.int().positive(),
  /** When Zeros said this sign-in ends. Unknown until then, and to an older `zeros`. */
  endsAt: z.int().positive().optional(),
});
const saved = z.strictObject({ account: z.string().uuid(), session });
const errorCode = z.object({ error: z.object({ code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/) }) });
export type CliAccountDependencies = {
  home?: string; secret?: typeof hiddenLine; out?: (line: string) => void;
  send?: (url: string, init: RequestInit) => Promise<Response>;
  client?: Pick<WorkOSDesktopClient, "verifyIssuedSession" | "refresh">;
  wait?: (ms: number) => Promise<void>; now?: () => number;
  /** The platform storage of the stored CLI login key; tests replace it. */
  store?: SealedKeyStoreDeps;
  /** Platform storage of the machine key; tests pass a Linux user-file store. */
  machineStore?: SealedKeyStoreDeps;
};
/** A refused step, with the service exit code it maps to (engine/host/service-exit.ts). */
class Refused extends Error {
  constructor(message: string, readonly exit: number = SERVICE_EXIT.failed) { super(message); }
  /** No CLI login is left here, or Zeros or WorkOS ended it. */
  signedOut = false;
}
const signedOut = (message: string) => Object.assign(new Refused(message, SERVICE_EXIT.needsSignIn), { signedOut: true });
/** The service exit code for a failure before the caller runs: permanent only when the owner must act. */
function serviceExit(error: unknown) {
  if (error instanceof Refused) return error.exit;
  if (error instanceof CliLoginBusyError || error instanceof TypeError || (error as Error | null)?.name === "TimeoutError") return SERVICE_EXIT.retryLater;
  return SERVICE_EXIT.failed;
}
/** The login was signed out, replaced or refused. Only a new login continues. */
export class CliLoginEnded extends Error {}
/** The access token lapsed before renewal succeeded. A later request renews it again. */
export class CliLoginPending extends Error {}
/** A refused Cloud editor request, with the route's error code when present. */
export class CliRequestRefused extends Error {
  /** `retryAfter`: how long the server asked to wait, in ms, at most five minutes. */
  constructor(readonly status: number, readonly code?: string, readonly retryAfter?: number) { super("Unavailable"); }
}
/** A reply's Retry-After as a wait in ms (see retryAfterMs). */
export function retryAfter(reply: Response, now = Date.now()): number | undefined {
  return retryAfterMs(reply.headers.get("retry-after"), now);
}
const RENEW_AHEAD_MS = 60_000;
/** 401 codes that end a sign-in. Any other 401, including `unauthorized`, which the control plane also returns when it
 * cannot refresh its signing keys, may pass: the caller retries. */
const ENDED_CODES = new Set(["session_revoked", "account_deleted", "account_suspended", "identity_superseded",
  "session_identity_mismatch", "email_unverified", "reauthentication_required"]);
const SIGN_OUT_UNCONFIRMED = "Could not confirm sign-out. Retry logout.";
export const LOGIN_EXPIRED = "Login expired. Run zeros login again.";
const LOGIN_ENDED = "Zeros ended this CLI login. Run zeros logout, then zeros login.";
/** The access token's issue time, from a token the WorkOS client already verified. */
function issuedAt(token: string) {
  try {
    const iat: unknown = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).iat;
    return typeof iat === "number" && Number.isFinite(iat) ? iat * 1000 : undefined;
  } catch { return undefined; }
}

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

const LOGIN_WARNING_MS = 14 * 24 * 60 * 60_000;
/** A warning once the CLI login's sign-in ends within 14 days, naming when; otherwise undefined. Unattended mirrors stop when it ends;
 * a host keeps running until it must register its Relay room again. */
export function loginEndingNotice(endsAt: number | undefined, now = Date.now()): string | undefined {
  if (endsAt === undefined || endsAt - now > LOGIN_WARNING_MS || endsAt <= now) return undefined;
  const when = new Date(endsAt).toISOString().slice(0, 16).replace("T", " ");
  return `This CLI login ends on ${when} UTC. Mirrors using it stop then until you sign in again. Hosts keep running; registering a Relay room again needs a new sign-in.`;
}

export type VerifiedCliAccount = {
  accountId: string;
  base: string;
  /** Aborts once this command observes login termination. Token refresh keeps the same signal. */
  readonly loginSignal?: AbortSignal;
  agentRequest?(action: "approve" | "turn" | "revoke" | "renew" | "current", input: unknown, signal?: AbortSignal): Promise<unknown>;
  /** `rollover`: a connect ticket bound to one editor socket's instance, so the relay can renew that socket in place.
   * `notExpiringBefore` (the issuer's clock) asks for a login token newer than the one the socket holds. */
  editor(workspaceId: string, connect: boolean, signal?: AbortSignal,
    rollover?: { instance: string; notExpiringBefore?: number; presented?: (expiresAt: number) => void }): Promise<unknown>;
  /** The issuer's clock, as measured from the tokens this run received. Absent in older test doubles. */
  serverNow?(): number;
  mirrorRecord(key: string): { exists(): boolean; read(): unknown; write(record: unknown): void; release(): void };
  /** The current access token's expiry on this computer's clock. Each request renews the login shortly before it. */
  readonly expiresAt: number;
  /** When Zeros says this login's sign-in ends (ms), if it knows. See loginEndingNotice. */
  readonly sessionEndsAt?: number;
  /** `retryAfter`: on a refusal, how long the server asked to wait (ms, at most five minutes). */
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<{ status: number; data: unknown; code?: string; retryAfter?: number }>;
  /** sync-repositories-v1: a workspace's repository list (`.../sync/repositories`) only, with post()'s reply contract. */
  get?(path: string, headers?: Record<string, string>): Promise<{ status: number; data: unknown; code?: string; retryAfter?: number }>;
  relay(action: "reserve" | "ticket" | "remove", body: unknown): Promise<{ status: number; data: unknown }>;
  /** The WorkOS session this login holds; a paired machine is bound to it. */
  readonly sessionId: string;
  /** A paired machine's own routes (DEVICE_ROUTES) only, with post()'s reply contract; 201 is JSON too, 204 is null. A
   * body travels only with PUT and POST. `device`: the command registration a device route acts for, sent as its three
   * headers and nothing else. */
  deviceRequest(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: unknown, device?: DeviceBinding):
    Promise<{ status: number; data: unknown; code?: string; retryAfter?: number }>;
  /** The command registration's event stream (GET /v1/cloud-v2/devices/<id>/events), read with parseEventStream. It
   * ends when nothing arrived for DEVICE_EVENTS_IDLE_MS (the server beats every 25 s) or `signal` aborts. A refusal
   * throws CliRequestRefused with its status and code. */
  deviceEvents(device: DeviceBinding, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
  /** The Dev approver's routes (APPROVER_ROUTES) only, with deviceRequest's reply contract. `device`: the approver's
   * own registration, sent as its three headers; absent only for the PUT that registers it. */
  approverRequest?(method: "GET" | "PUT" | "POST" | "DELETE", path: string, body?: unknown, device?: DeviceBinding):
    Promise<{ status: number; data: unknown; code?: string; retryAfter?: number }>;
  /** Server-side file links (FILE_LINK_ROUTES, `zeros link`) only, with deviceRequest's reply contract and no device
   * headers. */
  fileLinkRequest?(method: "GET" | "POST" | "DELETE", path: string, body?: unknown):
    Promise<{ status: number; data: unknown; code?: string; retryAfter?: number }>;
  /** Enrolled computers and their people (MACHINE_ROUTES) only, with deviceRequest's reply contract. */
  machineRequest?(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown):
    Promise<{ status: number; data: unknown; code?: string; retryAfter?: number }>;
};
/** A paired machine's command registration: the ids its device routes take, all lowercase UUIDs. */
export type DeviceBinding = { deviceId: string; registrationId: string; instanceId: string };
const DEVICE_EVENTS_IDLE_MS = 90_000;

const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
/** What deviceRequest may reach: pairing from a Cloud chat, the account's paired machines (and the approver keys revoked
 * for one), and a paired machine's own command registration and the requests addressed to it. */
const DEVICE_ROUTES: Record<"GET" | "PUT" | "POST" | "DELETE", RegExp> = {
  GET: new RegExp(`^/v1/cloud-v2/(?:device-pairings/${ID}(?:/about)?|machines|machines/${ID}/approver-revocations|devices/${ID}/requests/${ID})$`),
  PUT: new RegExp(`^/v1/cloud-v2/machines/${ID}/(?:registration|always-allow)$`),
  POST: new RegExp(`^/v1/cloud-v2/(?:device-pairings/(?:redeem|${ID}/(?:nonce|confirm))|machines/${ID}/(?:session|challenge)|devices/${ID}/(?:heartbeat|requests/${ID}/(?:received|claim|result|ack)))$`),
  DELETE: new RegExp(`^/v1/cloud-v2/(?:device-pairings|machines|devices)/${ID}$`),
};
/** What approverRequest may reach (`zeros machine approver`, Dev previews only): the approver's own registration, pairing
 * a computer from its side, and approving that computer's commands. Never a machine's routes, and deviceRequest never
 * reaches these. */
const APPROVER_ROUTES: Record<"GET" | "PUT" | "POST" | "DELETE", RegExp> = {
  GET: new RegExp(`^/v1/cloud-v2/(?:device-approvals|workspaces/${ID}/device-pairings/${ID})$`),
  PUT: new RegExp(`^/v1/cloud-v2/devices/${ID}$`),
  POST: new RegExp(`^/v1/cloud-v2/workspaces/${ID}/(?:device-pairings(?:/${ID}/(?:nonce|confirm))?|device-approvals/${ID})$`),
  DELETE: new RegExp(`^/v1/cloud-v2/(?:devices/${ID}|workspaces/${ID}/device-pairings/${ID}|device-approvers/[0-9a-f]{64})$`),
};
/** What fileLinkRequest may reach (`zeros link`, Dev previews only): the person's own file links. deviceRequest and
 * approverRequest never reach these, and this reaches nothing else. */
const FILE_LINK_ROUTES: Record<"GET" | "POST" | "DELETE", RegExp> = {
  GET: new RegExp(`^/v1/cloud-v2/file-links(?:/${ID})?$`),
  POST: new RegExp(`^/v1/cloud-v2/file-links(?:/${ID}/(?:pause|resume|paths))?$`),
  DELETE: new RegExp(`^/v1/cloud-v2/file-links/${ID}$`),
};
/** What machineRequest may reach (`zeros host enroll|release|people|projects`): computers people control from another
 * device, and who may use them. The other requests never reach these, and this reaches nothing else. */
const MACHINE_ROUTES: Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", RegExp> = {
  GET: new RegExp(`^/v1/remote-hosts/machines/${ID}$`),
  POST: new RegExp(`^/v1/remote-hosts/machines(?:/${ID}/projects)?$`),
  PUT: new RegExp(`^/v1/remote-hosts/machines/${ID}/people/${ID}$`),
  PATCH: new RegExp(`^/v1/remote-hosts/machines/${ID}$`),
  DELETE: new RegExp(`^/v1/remote-hosts/machines/${ID}(?:/people/${ID})?$`),
};
const DEVICE_ID = new RegExp(`^${ID}$`);
/** The three registration headers, only from ids that are lowercase UUIDs; anything else is refused. */
function deviceHeaders(device: DeviceBinding): Record<string, string> {
  if (![device.deviceId, device.registrationId, device.instanceId].every(value => typeof value === "string" && DEVICE_ID.test(value)))
    throw new Error("Invalid Cloud request");
  return { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId };
}

/** The routes of the preview `lease` (`zd-<id>/<lease>`), or of the built-in place. */
export function previewCalls(lease: string, deps: Pick<CliAccountDependencies, "send"> = {}): PreviewCalls | null {
  const base = placeBase(lease), send = deps.send ?? fetch;
  return base ? { base, request(url, init) {
    const options: RequestInit & { cache: "no-store" } = {
      ...init, redirect: "error", credentials: "omit", cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(15_000),
    };
    return send(url, options);
  } } : null;
}

/** A paired machine's own routes, under whatever `authorized` proves: this CLI login, or a pass (cli-pass-account.ts). */
export function deviceCalls({ base, request }: PreviewCalls, authorized: (send: (token: string) => Promise<Response>) => Promise<Response>, now: () => number):
  Pick<VerifiedCliAccount, "deviceRequest" | "deviceEvents"> {
  return {
    async deviceRequest(method, path, body, device) {
      if (!Object.hasOwn(DEVICE_ROUTES, method) || !DEVICE_ROUTES[method].test(path)) throw new Error("Invalid Cloud request");
      // A device route acts for exactly the registration its path names.
      const onDevice = /^\/v1\/cloud-v2\/devices\//.test(path);
      if (onDevice !== (device !== undefined) || device && !path.startsWith(`/v1/cloud-v2/devices/${device.deviceId}`)) throw new Error("Invalid Cloud request");
      const bound = device ? deviceHeaders(device) : {};
      const sends = method === "PUT" || method === "POST";
      const reply = await authorized(token => request(base + path, {
        method, ...(sends && { body: JSON.stringify(body ?? {}) }),
        // A command's result carries up to 2 MiB of output, as the Mac app's does.
        ...(path.endsWith("/result") && { signal: AbortSignal.timeout(60_000) }),
        headers: { ...bound, authorization: "Bearer " + token, ...(sends && { "content-type": "application/json" }) },
      }));
      if (reply.status === 204) { await reply.body?.cancel().catch(() => {}); return { status: 204, data: null }; }
      if (reply.status !== 200 && reply.status !== 201) {
        const code = errorCode.safeParse(await json(reply).catch(() => null));
        const after = retryAfter(reply, now());
        return { status: reply.status, data: null, ...(code.success && { code: code.data.error.code }), ...(after !== undefined && { retryAfter: after }) };
      }
      return { status: reply.status, data: await json(reply) };
    },
    async deviceEvents(device, signal) {
      const path = `/v1/cloud-v2/devices/${device.deviceId}/events`, bound = deviceHeaders(device);
      // Headers within the usual 15 s; then the stream lives while it is not idle.
      const idle = new AbortController(), opening = setTimeout(() => idle.abort(), 15_000);
      let reply: Response;
      try {
        reply = await authorized(token => request(base + path, {
          method: "GET", signal: AbortSignal.any([signal, idle.signal]),
          headers: { ...bound, authorization: "Bearer " + token, accept: "text/event-stream" },
        }));
      } finally { clearTimeout(opening); }
      if (reply.status !== 200 || !reply.body || reply.redirected) {
        const code = errorCode.safeParse(await json(reply).catch(() => null));
        throw new CliRequestRefused(reply.status, code.success ? code.data.error.code : undefined, retryAfter(reply, now()));
      }
      // The opening timeout ended with the headers; from here only silence (or `signal`) ends the stream.
      const source = reply.body, reader = source.getReader();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const pet = () => { clearTimeout(timer); timer = setTimeout(() => idle.abort(), DEVICE_EVENTS_IDLE_MS); timer.unref?.(); };
      return new ReadableStream<Uint8Array>({
        start: () => pet(),
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) { clearTimeout(timer); controller.close(); return; }
            pet(); controller.enqueue(chunk.value);
          } catch (error) { clearTimeout(timer); controller.error(error); }
        },
        async cancel() { clearTimeout(timer); await reader.cancel().catch(() => {}); },
      });
    },
  };
}

/** `service`: failures before `onVerified` return the service exit codes instead of 1. `storedUnlock`: open the login
 * with its stored CLI login key and never prompt, as an unattended start must. `waitForZeros`: a long-running caller
 * waits out a Zeros that is briefly unavailable (503) while it confirms the account, instead of failing. */
export async function runCliAccount(args: readonly string[], deps: CliAccountDependencies = {},
  onVerified?: (account: VerifiedCliAccount) => Promise<number>,
  options: { service?: boolean; storedUnlock?: boolean; waitForZeros?: boolean;
    /** Uses the stored CLI login key where there is one, and asks for the phrase only without it. */
    storedKeys?: boolean;
    /** A caller that can go on without a CLI login. Null: it can't, so this says what is missing. */
    signedOut?: () => Promise<number | null> } = {}) {
  // `login unlock-key <verb> --preview <lease>` manages the stored key; `whoami` may add `--stored-unlock`.
  const keyVerb = args[0] === "login" && args[1] === "unlock-key" ? args[2] : undefined;
  const [command, flag, lease, ...extra] = keyVerb === undefined ? args : [args[0], ...args.slice(3)];
  const out = deps.out ?? console.log;
  if (args.length === 2 && flag === "--help") { out(usage); return 0; }
  const withoutPhrase = keyVerb === "remove" && extra.length === 1 && extra[0] === "--without-phrase";
  const storedUnlock = !!options.storedUnlock || keyVerb === undefined && command === "whoami" && extra.length === 1 && extra[0] === "--stored-unlock";
  if (!command || !["login", "whoami", "logout"].includes(command) ||
    flag !== "--preview" || !lease || !isPlace(lease) ||
    (keyVerb === undefined ? extra.length !== Number(storedUnlock && !options.storedUnlock)
      : !["store", "status", "remove"].includes(keyVerb) || extra.length !== Number(withoutPhrase))) {
    out(usage);
    return 2;
  }
  const calls = previewCalls(lease, deps);
  if (!calls) return 2;
  const { base, request } = calls;
  const now = deps.now ?? Date.now;
  const wait = deps.wait ?? sleep;
  const secret = deps.secret ?? hiddenLine;
  const client = deps.client ?? new WorkOSDesktopClient({
    config: auth,
    fetch: (input, init) => request(String(input), init ?? {}),
  });
  const me = (access: string, signIn?: string) => request(base + "/v1/me", {
    headers: { authorization: "Bearer " + access, ...(signIn && { "x-zeros-cli-sign-in": signIn }) },
  });
  /** The Zeros account `/v1/me` confirmed, or a refusal with its service exit code. */
  const confirmed = async (reply: Response) => {
    if (reply.status === 503) throw new Refused("Zeros sign-in is temporarily unavailable. Retry shortly.", SERVICE_EXIT.retryLater);
    if (!reply.ok) {
      const code = reply.status === 401 ? errorCode.safeParse(await json(reply).catch(() => null)) : undefined;
      if (code?.success && ENDED_CODES.has(code.data.error.code)) throw signedOut(`${SERVER_TITLE} did not confirm this account.`);
      throw new Refused(`${SERVER_TITLE} did not confirm this account.`, reply.status === 401 || reply.status === 429 || reply.status >= 500 ? SERVICE_EXIT.retryLater : SERVICE_EXIT.failed);
    }
    const body = z.object({ user: z.object({ id: z.string().uuid() }),
      // Newer servers say when a desktop sign-in ends; an unreadable value is treated as unknown.
      session: z.object({ expiresAt: z.iso.datetime().nullable() }).optional().catch(undefined) }).parse(await json(reply));
    const ends = body.session?.expiresAt ? Date.parse(body.session.expiresAt) : undefined;
    return { id: body.user.id, ends };
  };
  const identify = async (access: string) => {
    // A fresh salt lets the app recognize its own Mac for this one notification.
    const salt = randomUUID();
    const [name, local] = await Promise.all([computerName().catch(() => ""), machineIdFor(salt)]);
    const signIn = Buffer.from(JSON.stringify({ name, ...(local && { origin: salt + ":" + local }) })).toString("base64url");
    return (await confirmed(await me(access, signIn))).id;
  };
  /** Every use of a released program needs this, so somebody without it hears so before anything is kept here. */
  const mayConnect = async (access: string) => {
    const reply = await request(base + "/v1/remote-hosts/machines", { headers: { authorization: "Bearer " + access } });
    const code = reply.status === 403 ? errorCode.safeParse(await json(reply).catch(() => null)) : undefined;
    if (code?.success && code.data.error.code === "remote_machines_not_available") throw new Refused("Your account can't connect computers yet.");
  };
  const revoke = async (access: string) => {
    const reply = await request(base + "/v1/auth/sessions/end-current", {
      method: "POST", headers: { authorization: "Bearer " + access },
    });
    if (reply.status === 204) return;
    // A sign-in Zeros already ended needs no revocation.
    const code = reply.status === 401 ? errorCode.safeParse(await json(reply).catch(() => null)) : undefined;
    if (!code?.success || !ENDED_CODES.has(code.data.error.code)) throw new Refused(SIGN_OUT_UNCONFIRMED);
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

  const home = deps.home ?? homedir(), name = lease.replace("/", "-");
  // Prompts and device sign-in run before the vault lock. A command waiting
  // for its phrase must not block another command's renewal or disconnect.
  const locked = async <T>(step: (vault: ReturnType<typeof accountVault>) => Promise<T>) => {
    const vault = await openAccountVault(home, name, wait);
    try { return await step(vault); } finally { vault.release(); }
  };
  // The typed phrase, or the stored CLI login key: either opens the login and its mirror records.
  let phrase: VaultUnlock, record: z.infer<typeof saved>, id: string, keyed = false, sessionEndsAt: number | undefined;
  // How far the issuer's clock runs ahead of this computer's, measured from each token received in this run. A token's
  // expiry is judged by its lifetime as received, so a slow local clock never presents an expired token.
  let skew = 0;
  const received = (token: string) => {
    const issued = issuedAt(token);
    if (issued !== undefined) skew = issued - now();
  };
  const deadline = (current: z.infer<typeof session>) => current.expiresAt - skew;
  /** A login that can't be renewed: whoever signed it out from elsewhere ends its records too, reaching its end doesn't. */
  const drop = (vault: ReturnType<typeof accountVault>, { account, session: { endsAt } }: z.infer<typeof saved>) => {
    if (command !== "logout" && endsAt !== undefined && now() + skew >= endsAt - RENEW_AHEAD_MS) vault.runOut(phrase, account);
    else vault.remove();
  };
  /** At logout: the sign-in this computer was paired under ends too, or its key could go on renewing it. That may be an
   * earlier one than the CLI login's. True when there was a pairing. */
  const endPairing = async () => {
    const paired = await readMachineIdentity(home, name, deps.machineStore);
    if (paired.kind === "retry") throw new Refused(SIGN_OUT_UNCONFIRMED);
    // A lost key can't renew anything.
    if (paired.kind !== "ready" || !paired.record.machineId || !paired.record.boundSessionId) return false;
    const { kind } = await askByKey(calls, "end", paired, now());
    if (!["ended", "older", "machine_released", "machine_proof_invalid"].includes(kind)) throw new Refused(SIGN_OUT_UNCONFIRMED);
    return true;
  };
  /** After logout: the stored key must not outlive its login. Best effort; a key left behind is named. */
  async function forgetKey(had: boolean) {
    if (!had) return;
    try {
      // The login's removal already tries; this reaches a key that attempt left behind and names why.
      if (storedVaultKey(home, name, deps.store)) await removeVaultKey(home, name, null, deps.store);
      out("Removed the stored CLI login key.");
    } catch (error) {
      out(`The stored CLI login key couldn't be removed: ${error instanceof SealedKeyStoreError ? error.message : "its storage did not answer."} ` +
        `Remove it with zeros login unlock-key remove${atPlace(lease)} --without-phrase.`);
    }
  }
  /** `zeros login unlock-key`: the stored CLI login key that lets a service open this login without its phrase. Status
   * and removal without the phrase work after logout too, so a key left behind can still be found and removed. */
  async function manageKey(verb: string) {
    if (verb !== "status" && !withoutPhrase && !await locked(async vault => vault.exists())) throw new Refused("Signed out. Run zeros login first.");
    if (verb === "status") {
      const storage = storedVaultKey(home, name, deps.store);
      out(storage ? `CLI login key stored: ${storage}. ${VAULT_KEY_PROTECTION[storage]}` : "No CLI login key is stored for this CLI login.");
      return 0;
    }
    if (verb === "remove" && withoutPhrase) {
      const { removed } = await removeVaultKey(home, name, null, deps.store);
      out(removed ? "Removed the stored CLI login key. Run zeros login unlock-key remove with the phrase to also re-seal this login's records."
        : "No CLI login key is stored for this CLI login.");
      return 0;
    }
    const typed = await secret("CLI unlock phrase: ");
    // Checked first, so a wrong phrase is named as such.
    await locked(async vault => {
      try { saved.parse(vault.open(typed)); } catch { throw new Refused("That is not this CLI login's unlock phrase."); }
    });
    if (verb === "store") {
      const storage = await storeVaultKey(home, name, typed, deps.store);
      out(`Stored the CLI login key: ${storage}. ${VAULT_KEY_PROTECTION[storage]}`);
      return 0;
    }
    const { removed } = await removeVaultKey(home, name, typed, deps.store);
    out(removed ? "Removed the stored CLI login key. This CLI login needs its unlock phrase again."
      : "No CLI login key was stored. This login's records now open with the phrase alone.");
    return 0;
  }
  try {
    if (keyVerb !== undefined) return await manageKey(keyVerb);
    if (command === "login") {
      if (await locked(async vault => vault.exists())) throw new Refused("A CLI login already exists. Run whoami or logout first.");
      const chosen = await secret("Choose a CLI unlock phrase (12 or more characters): ");
      if (chosen.length < 12 || chosen.length > 1024 || chosen !== await secret("Confirm the phrase: "))
        throw new Refused("Unlock phrases must match and be 12 to 1024 characters.");
      const { verified, expired } = await login();
      try {
        const account = await identify(verified.accessToken);
        if (builtPlace) await mayConnect(verified.accessToken);
        if (expired() || verified.expiresAt <= now()) throw new Refused("Device code expired. Run login again.");
        await locked(async vault => {
          if (vault.exists()) throw new Refused("A CLI login already exists. Run whoami or logout first.");
          await vault.begin(chosen, saved.parse({ account, session: verified }), account, deps.store);
        });
      } catch (error) {
        await revoke(verified.accessToken).catch(() => {});
        throw error;
      }
      // Without it, later commands only have to name the preview.
      if (!builtPlace) try { const { root, check } = vaultRoot(home); check(); rememberPreview(root, lease); } catch { /* Named each time, as before. */ }
      out(`Signed in to ${SERVER_TITLE}.`);
      return 0;
    }
    if (!await locked(async vault => vault.exists())) {
      const kept = command === "logout" && await locked(async vault => vault.forgetKept(deps.store));
      if (command !== "logout" || !await endPairing() && !kept) throw signedOut("Signed out. Run zeros login first.");
      out(`Signed out of ${SERVER_TITLE}.`);
      return 0;
    }
    // Whoever used zeros setup never chose a phrase.
    if (storedUnlock || (options.storedKeys || builtPlace) && storedVaultKey(home, name, deps.store)) {
      // It takes the login lock briefly itself, so it runs before `locked`.
      const loaded = await loadStoredVaultKey(home, name, deps.store);
      if (!loaded.ok) throw new Refused(loaded.message, unlockExitCode(loaded));
      phrase = loaded.key;
    } else phrase = await secret("CLI unlock phrase: ");
    // A long-running caller waits out a 503 from Zeros. Each attempt opens the login again, renewing a token near
    // expiry, so a wait longer than the token's life never presents a lapsed one. The lock is held only while opening.
    for (let attempt = 0; ; attempt++) {
      const opened = await locked(async vault => {
        if (!vault.exists()) throw signedOut("Signed out. Run zeros login first.");
        const record = saved.parse(vault.open(phrase));
        const unpaired = command === "logout" && await endPairing();
        if (deadline(record.session) <= now() + RENEW_AHEAD_MS) {
          const prior = record.session;
          const next = await client.refresh({ refreshToken: prior.refreshToken, expectedSubject: prior.providerSubject,
            expectedSessionId: prior.sessionId });
          if (next.status === "terminal") {
            drop(vault, record);
            if (unpaired) return undefined;
            throw signedOut(LOGIN_EXPIRED);
          }
          if (next.status !== "active") {
            // WorkOS can rotate the refresh token even if verification is
            // temporarily unavailable. Keep the original account binding.
            if (next.replacementRefreshToken) {
              prior.refreshToken = next.replacementRefreshToken;
              vault.save(phrase, saved.parse(record));
            }
            throw new Refused("Unable to refresh this login. Retry later.", SERVICE_EXIT.retryLater);
          }
          record.session = { ...session.parse(next.session), endsAt: prior.endsAt };
          received(record.session.accessToken);
          vault.save(phrase, record);
        }
        if (command !== "logout") return record;
        await revoke(record.session.accessToken);
        try { keyed = !!storedVaultKey(home, name, deps.store); } catch { keyed = true; }
        vault.remove();
        return undefined;
      });
      if (!opened) {
        await forgetKey(keyed);
        out(`Signed out of ${SERVER_TITLE}.`);
        return 0;
      }
      record = opened;
      const reply = await me(record.session.accessToken);
      if (reply.status !== 503 || !options.waitForZeros) { ({ id, ends: sessionEndsAt } = await confirmed(reply)); break; }
      if (!attempt) out("Zeros sign-in is temporarily unavailable. Retrying.");
      const delay = retryAfter(reply, now()) ?? [1_000, 3_000, 10_000, 30_000, 60_000][Math.min(attempt, 4)]!;
      await reply.body?.cancel().catch(() => {});
      await wait(delay);
    }
    if (id !== record.account) throw new Refused("Account changed. Sign out before continuing.", SERVICE_EXIT.needsSignIn);
    if (sessionEndsAt !== undefined && sessionEndsAt !== record.session.endsAt) await locked(async vault => {
      const latest = vault.exists() ? saved.parse(vault.open(phrase)) : undefined;
      if (latest?.session.sessionId !== record.session.sessionId) return;
      latest.session.endsAt = record.session.endsAt = sessionEndsAt;
      vault.save(phrase, latest);
    }).catch(() => { /* The next command saves it. */ });
  } catch (error) {
    if (error instanceof Refused && error.signedOut && options.signedOut) {
      const code = await options.signedOut();
      if (code !== null) return code;
    }
    out(error instanceof Refused || error instanceof CliLoginBusyError || error instanceof CliVaultBusyError || error instanceof SealedKeyStoreError
      ? error.message
      : `Could not verify the CLI login. Check ${builtPlace ? "your connection" : "the preview"}, terminal and unlock phrase.`);
    return options.service ? serviceExit(error) : 1;
  }
  if (!onVerified) {
    out(SERVER_TITLE + " account " + id);
    const notice = loginEndingNotice(sessionEndsAt, now());
    if (notice) out(notice);
    return 0;
  }
  // A long-running command renews its own login. Each renewal takes the
  // vault lock again, so a rotated refresh token is saved before another
  // process can present the old one.
  let live = record.session;
  const lifetime = new AbortController();
  let renewing: Promise<void> | undefined;
  const end = (message: string) => {
    const error = new CliLoginEnded(message);
    lifetime.abort(error);
    return error;
  };
  /** `force`: the server refused the current token. Adopt one another command saved since, or refresh now. */
  const renew = async (force = false) => {
    let store: ReturnType<typeof accountVault>;
    // Another command holding the lock briefly delays renewal. The current
    // token still lasts, so a later request retries.
    try { store = await openAccountVault(home, name, undefined, 8); } catch (error) {
      if (error instanceof CliLoginBusyError) throw new CliLoginPending();
      throw end("CLI login unavailable. Run zeros login again.");
    }
    try {
      if (!store.exists()) throw end("Signed out. Run zeros login again.");
      let latest: z.infer<typeof saved>;
      try { latest = saved.parse(store.open(phrase)); } catch { throw end("CLI login changed. Run zeros login again."); }
      if (latest.account !== id || latest.session.sessionId !== live.sessionId ||
          latest.session.providerSubject !== live.providerSubject) throw end("CLI login changed. Run zeros login again.");
      const adopted = latest.session.accessToken !== live.accessToken;
      if (force ? !adopted : deadline(latest.session) <= now() + RENEW_AHEAD_MS) {
        const next = await client.refresh({ refreshToken: latest.session.refreshToken,
          expectedSubject: live.providerSubject, expectedSessionId: live.sessionId });
        if (next.status === "terminal") {
          const error = end(LOGIN_EXPIRED);
          drop(store, latest);
          throw error;
        }
        if (next.status !== "active") {
          if (next.replacementRefreshToken) {
            latest.session.refreshToken = next.replacementRefreshToken;
            store.save(phrase, saved.parse(latest));
          }
          throw new CliLoginPending();
        }
        latest.session = { ...session.parse(next.session), endsAt: latest.session.endsAt };
        received(latest.session.accessToken);
        store.save(phrase, latest);
      }
      live = latest.session;
    } finally { store.release(); }
  };
  const access = async () => {
    if (!lifetime.signal.aborted && now() >= deadline(live) - RENEW_AHEAD_MS) {
      renewing ??= renew().finally(() => { renewing = undefined; });
      // A failed renewal is retried by a later request while the token lasts.
      await renewing.catch(() => {});
    }
    lifetime.signal.throwIfAborted();
    if (now() >= deadline(live) - 10_000) throw new CliLoginPending();
    return live;
  };
  // A 401 can mean the token lapsed early by the server's clock: renew once (at most once a minute) and retry once.
  // A 401 that still follows ends the login only for a code that says so; otherwise the caller retries later.
  let forcedAt = -Infinity, refusing = false;
  const refused = async (reply: Response) => {
    const code = errorCode.safeParse(await json(reply).catch(() => null));
    if (code.success && ENDED_CODES.has(code.data.error.code)) throw end(LOGIN_ENDED);
    if (!refusing) out("Zeros refused a fresh sign-in token. Retrying.");
    refusing = true;
    return new CliLoginPending();
  };
  const authorized = async (send: (token: string, expiresAt: number) => Promise<Response>) => {
    const { accessToken: token, expiresAt } = await access();
    let reply = await send(token, expiresAt);
    if (reply.status === 401 && now() - forcedAt >= 60_000) {
      await reply.body?.cancel().catch(() => {});
      await renewing?.catch(() => {});
      if (!lifetime.signal.aborted && live.accessToken === token) {
        forcedAt = now();
        renewing ??= renew(true).finally(() => { renewing = undefined; });
        await renewing.catch(() => {});
      }
      lifetime.signal.throwIfAborted();
      if (live.accessToken === token) throw new CliLoginPending();
      const next = await access();
      reply = await send(next.accessToken, next.expiresAt);
    }
    if (reply.status === 401) throw await refused(reply);
    refusing = false;
    return reply;
  };
  /** A Cloud sync request with this login: only success payloads are JSON contracts. An error keeps its status, and its
   * route code when present, even if the body is HTML or empty. */
  const syncCall = async (path: string, init: { method: "GET" | "POST"; body?: string; headers: Record<string, string> }) => {
    const reply = await authorized(token => request(base + path, { ...init, headers: { ...init.headers, authorization: "Bearer " + token } }));
    if (reply.status !== 200) {
      const code = errorCode.safeParse(await json(reply).catch(() => null));
      const after = retryAfter(reply, now());
      return { status: reply.status, data: null, ...(code.success && { code: code.data.error.code }), ...(after !== undefined && { retryAfter: after }) };
    }
    return { status: reply.status, data: await json(reply) as unknown };
  };
  // The login lock is free while the caller runs. A disconnect or logout in
  // another process needs the same vault.
  /** One signed-in JSON request to a route its caller already allowed. */
  const call = async (method: string, path: string, body?: unknown, features?: string) => {
    const sends = method !== "GET" && method !== "DELETE";
    const reply = await authorized(token => request(base + path, {
      method, ...(sends && { body: JSON.stringify(body ?? {}) }),
      headers: { authorization: "Bearer " + token, ...(sends && { "content-type": "application/json" }), ...(features && { "x-zeros-client-features": features }) },
    }));
    if (reply.status === 204) { await reply.body?.cancel().catch(() => {}); return { status: 204, data: null }; }
    if (reply.status !== 200 && reply.status !== 201) {
      const code = errorCode.safeParse(await json(reply).catch(() => null));
      const after = retryAfter(reply, now());
      return { status: reply.status, data: null, ...(code.success && { code: code.data.error.code }), ...(after !== undefined && { retryAfter: after }) };
    }
    return { status: reply.status, data: await json(reply) };
  };
  return onVerified({
    accountId: id,
    ...(sessionEndsAt !== undefined && { sessionEndsAt }),
    get expiresAt() { return deadline(live); },
    serverNow: () => now() + skew,
    base,
    loginSignal: lifetime.signal,
    async agentRequest(action, input, signal) {
      if (!["approve", "turn", "revoke", "renew", "current"].includes(action)) throw new Error("Unavailable");
      const stop = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
      stop.throwIfAborted();
      const reply = await authorized(token => {
        stop.throwIfAborted();
        const timeout = AbortSignal.timeout(action === "turn" ? 85_000 : 15_000);
        return request(base + "/v1/remote-agent/" + action, {
          method: "POST", body: JSON.stringify(input),
          headers: { authorization: "Bearer " + token, "content-type": "application/json" },
          signal: AbortSignal.any([stop, timeout]),
        });
      });
      stop.throwIfAborted();
      if (!reply.ok || reply.redirected) { await reply.body?.cancel(); throw new Error("Unavailable"); }
      const data = await json(reply);
      stop.throwIfAborted();
      return data;
    },
    async editor(workspaceId, connect, signal, rollover) {
      if (!z.uuid().safeParse(workspaceId).success || rollover && (!connect || !z.uuid().safeParse(rollover.instance).success))
        throw new Error("Unavailable");
      const wanted = rollover?.notExpiringBefore;
      if (wanted !== undefined && live.expiresAt <= wanted) {
        await renewing?.catch(() => {});
        if (!lifetime.signal.aborted && live.expiresAt <= wanted) {
          renewing ??= renew(true).finally(() => { renewing = undefined; });
          await renewing.catch(() => {});
        }
        lifetime.signal.throwIfAborted();
        if (live.expiresAt <= wanted) throw new CliLoginPending();
      }
      const path = "/v1/cloud-v2/workspaces/" + workspaceId;
      const reply = await authorized((token, expiresAt) => {
        rollover?.presented?.(expiresAt);
        return request(base + path + (connect ? "/connect?wakePolicy=explicit" : ""), {
          ...(signal && { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }),
          ...(connect ? { method: "POST", body: JSON.stringify({ wake: false }) } : { method: "GET" }),
          headers: { authorization: "Bearer " + token, "content-type": "application/json",
            ...(rollover && { "x-zeros-client-features": CLIENT_TOKEN_ROLLOVER_FEATURE, "x-zeros-client-instance": rollover.instance }) },
        });
      });
      if (!reply.ok) {
        const code = errorCode.safeParse(await json(reply).catch(() => null));
        throw new CliRequestRefused(reply.status, code.success ? code.data.error.code : undefined, retryAfter(reply, now()));
      }
      return json(reply);
    },
    mirrorRecord(key) {
      const storage = accountVault(home, name, key);
      return {
        exists: storage.exists,
        read: () => storage.open(phrase),
        write: data => storage.save(phrase, data),
        release: storage.release,
      };
    },
    post(path, body, headers) {
      if (!/^\/v1\/cloud-v2\/workspaces\/[a-f0-9-]{36}\/sync\/(?:grant|device(?:\/disconnect)?)$/.test(path))
        throw new Error("Invalid Cloud request");
      return syncCall(path, { method: "POST", body: JSON.stringify(body), headers: { ...headers, "content-type": "application/json" } });
    },
    get(path, headers) {
      if (!/^\/v1\/cloud-v2\/workspaces\/[a-f0-9-]{36}\/sync\/repositories$/.test(path)) throw new Error("Invalid Cloud request");
      return syncCall(path, { method: "GET", headers: { ...headers } });
    },
    get sessionId() { return live.sessionId; },
    ...deviceCalls({ base, request }, authorized, now),
    async approverRequest(method, path, body, device) {
      if (!Object.hasOwn(APPROVER_ROUTES, method) || !APPROVER_ROUTES[method].test(path)) throw new Error("Invalid Cloud request");
      // Only the registering PUT goes without the approver's registration, and a /devices/ route acts for that one only.
      const onDevice = /^\/v1\/cloud-v2\/devices\//.test(path);
      if ((method === "PUT") !== (device === undefined) || onDevice && device && path !== `/v1/cloud-v2/devices/${device.deviceId}`)
        throw new Error("Invalid Cloud request");
      const bound = device ? deviceHeaders(device) : {};
      const sends = method === "PUT" || method === "POST";
      const reply = await authorized(token => request(base + path, {
        method, ...(sends && { body: JSON.stringify(body ?? {}) }),
        headers: { ...bound, authorization: "Bearer " + token, ...(sends && { "content-type": "application/json" }) },
      }));
      if (reply.status === 204) { await reply.body?.cancel().catch(() => {}); return { status: 204, data: null }; }
      if (reply.status !== 200 && reply.status !== 201) {
        const code = errorCode.safeParse(await json(reply).catch(() => null));
        const after = retryAfter(reply, now());
        return { status: reply.status, data: null, ...(code.success && { code: code.data.error.code }), ...(after !== undefined && { retryAfter: after }) };
      }
      return { status: reply.status, data: await json(reply) };
    },
    async fileLinkRequest(method, path, body) {
      if (!Object.hasOwn(FILE_LINK_ROUTES, method) || !FILE_LINK_ROUTES[method].test(path)) throw new Error("Invalid Cloud request");
      return call(method, path, body, FILE_LINK_STATUS_FEATURE);
    },
    async machineRequest(method, path, body) {
      if (!Object.hasOwn(MACHINE_ROUTES, method) || !MACHINE_ROUTES[method].test(path)) throw new Error("Invalid machine request");
      return call(method, path, body);
    },
    async relay(action, body) {
      if (!["reserve", "ticket", "remove"].includes(action)) throw new Error("Unavailable");
      const reply = await authorized(token => request(base + "/v1/remote-hosts/relay/" + action, {
        method: "POST", body: JSON.stringify(body),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      }));
      if (reply.status !== 200 || reply.redirected) {
        await reply.body?.cancel().catch(() => {});
        return { status: reply.status, data: null };
      }
      return { status: reply.status, data: await json(reply) };
    },
  });
}
