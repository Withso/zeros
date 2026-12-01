import { createDecipheriv, createHmac } from "node:crypto";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Config } from "./config.js";
import { PREVIEW_API_ORIGIN, PREVIEW_APP_ORIGIN, PREVIEW_LEASE_HEADER } from "./development-environment.js";
import { HttpError } from "./authz.js";
import { CloudGithubConnectionMutationSchema } from "./cloud/github-connection-contract.js";
import type { CloudGithubConnections } from "./cloud/github-connections.js";

const startPath = "/v1/github/oauth/start";
// The independent edge and API clocks can differ. Allow positive skew only on
// the maximum lifetime check, so an already-expired envelope still fails.
const MAX_ROUTER_CLOCK_LEAD_MS = 5_000;
const envelope = z.strictObject({ version: z.literal(1), iv: z.string().length(16), ciphertext: z.string() });
const start = z.strictObject({
  kind: z.literal("cloud").optional(),
  expiresAt: z.int(),
  authorization: z.string().regex(/^Bearer [!-~]+$/),
  input: z.record(z.string(), z.unknown()),
});
const callbackFields = { expiresAt: z.int(), state: z.string().regex(/^[a-zA-Z0-9_-]{43}$/) };
const callback = z.union([
  z.strictObject({ ...callbackFields, code: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/) }),
  z.strictObject({ ...callbackFields, error: z.enum(["access_denied", "oauth_failed"]) }),
]);
const cloudFields = { kind: z.literal("cloud"), expiresAt: z.int(), state: z.string().regex(/^zcg_[A-Za-z0-9_-]{43}$/) };
const cloudCallback = z.union([
  z.strictObject({ ...cloudFields, code: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/) }),
  z.strictObject({ ...cloudFields, error: z.enum(["access_denied", "oauth_failed"]) }),
  z.strictObject({ ...cloudFields, setupAction: z.enum(["install", "update"]) }),
]);
const callbackPayload = z.union([callback, cloudCallback]);

export function previewGithubRouter(config: Config, app: Hono, fixtureCloud = false) {
  const identity = config.development;
  if (!identity || !("kind" in identity) || identity.kind !== "preview" || !config.previewRouterProof ||
      !/^[a-f0-9]{64}$/.test(config.previewRouterProof)) return;
  const github = config.github;
  const configured = github?.oauthCallbackUrl === PREVIEW_API_ORIGIN + "/v1/github/oauth/callback" &&
      github.completionPageUrl === PREVIEW_APP_ORIGIN + "/github/connected" &&
      github.webBaseUrl === "https://github.com" && github.apiBaseUrl === "https://api.github.com";
  if (!configured && !fixtureCloud) return;

  const proof = Buffer.from(config.previewRouterProof, "hex");
  return {
    lease: identity.lease,
    cloudOnly: !configured,
    aad: Buffer.from(identity.slot + "." + identity.lease),
    key: (operation: "start" | "callback") => createHmac("sha256", proof)
      .update(`zeros-dev/github-oauth-${operation}/v1`).digest(),
    // Re-enter the ordinary route in process with only the encrypted principal and input.
    // This includes the same WorkOS verification, per-user limits and state transaction.
    start: (authorization: string, input: Record<string, unknown>, kind?: "cloud") => app.request(kind === "cloud" ? "/v1/cloud-v2/github/connection" : startPath, {
      method: "POST", headers: { authorization, "content-type": "application/json", [PREVIEW_LEASE_HEADER]: identity.lease },
      body: JSON.stringify(input),
    }),
  };
}

type Router = NonNullable<ReturnType<typeof previewGithubRouter>>;
function invalid() { return new HttpError(400, "github_router_invalid", "Invalid Dev GitHub request."); }

function decode(value: string) {
  const bytes = Buffer.from(value, "base64url");
  if (!value || bytes.toString("base64url") !== value) throw invalid();
  return bytes;
}

async function open(c: Context, router: Router, operation: "start" | "callback"): Promise<unknown> {
  if (c.req.header(PREVIEW_LEASE_HEADER) !== router.lease) throw invalid();
  try {
    const sealed = envelope.parse(await c.req.json());
    const ciphertext = decode(sealed.ciphertext);
    if (ciphertext.length <= 16) throw invalid();
    const cipher = createDecipheriv("aes-256-gcm", router.key(operation), decode(sealed.iv), { authTagLength: 16 });
    cipher.setAAD(router.aad);
    cipher.setAuthTag(ciphertext.subarray(-16));
    const payload = JSON.parse(Buffer.concat([cipher.update(ciphertext.subarray(0, -16)), cipher.final()]).toString("utf8"));
    const now = Date.now();
    const windowMs = operation === "start" ? 30_000 : 600_000;
    if (!Number.isSafeInteger(payload?.expiresAt) || payload.expiresAt <= now ||
        payload.expiresAt > now + windowMs + MAX_ROUTER_CLOCK_LEAD_MS) throw invalid();
    return payload;
  } catch { throw invalid(); }
}

export function mountPreviewGithubReceivers(app: Hono, router: Router,
  finish?: (c: Context, state: string, code?: string, error?: string) => Promise<Response>,
  finishCloud?: CloudGithubConnections["callback"]) {
  const limit = bodyLimit({ maxSize: 64 * 1024 });
  app.post("/v1/github/oauth/router-start", limit, async c => {
    const payload = start.safeParse(await open(c, router, "start"));
    if (!payload.success) throw invalid();
    const { authorization, input, kind } = payload.data;
    if (router.cloudOnly && kind !== "cloud") throw invalid();
    if (kind === "cloud" && (input.action !== "oauth" || !CloudGithubConnectionMutationSchema.safeParse(input).success)) throw invalid();
    const result = await router.start(authorization, input, kind);
    const headers = new Headers(result.headers);
    headers.set("X-Zeros-Github-Callback", "sealed-v1");
    return new Response(result.body, { status: result.status, headers });
  });
  if (router.cloudOnly || !finish) return;
  app.post("/v1/github/oauth/router-callback", limit, async c => {
    const payload = callbackPayload.safeParse(await open(c, router, "callback"));
    if (!payload.success) throw invalid();
    const data = payload.data;
    if ("kind" in data) {
      if (!finishCloud) throw invalid();
      await finishCloud(data.state, "code" in data ? data.code : undefined, "error" in data,
        "setupAction" in data ? data.setupAction : undefined);
      c.header("X-Zeros-Github-Callback", "sealed-v1");
      return c.body(null, 204);
    }
    return "code" in data ? finish(c, data.state, data.code) : finish(c, data.state, undefined, data.error);
  });
}
