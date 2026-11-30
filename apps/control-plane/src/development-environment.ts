import { parseDatabaseTarget } from "./database-target.js";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { DEVELOPMENT_BUILD } from "./development-build.js";
import type pg from "pg";

export type LocalDevelopmentIdentity = { owner: string; runId: string };
export type HostedDevelopmentIdentity = LocalDevelopmentIdentity & {
  generation: string; sourceSha256: string; workerInputsSha256: string;
};
/** One Zeros Dev preview: an Alpha-shaped backend that Zeros Internal deploys
 * into a Railway environment, either a reusable slot (`zd-1`, `zd-2`, …) or one
 * created for it (`zd-<id>`). A later lease of a slot is a different preview,
 * so requests carry the lease the router read from the path. */
export type PreviewDevelopmentIdentity = { kind: "preview"; id: string; slot: string; lease: string; commit: string };
export type DevelopmentIdentity = LocalDevelopmentIdentity | HostedDevelopmentIdentity | PreviewDevelopmentIdentity;

export const PREVIEW_API_ORIGIN = "https://dev-api.zeros.build";
export const PREVIEW_APP_ORIGIN = "https://dev-app.zeros.build";
export const PREVIEW_LEASE_HEADER = "x-zeros-preview-lease";

/** Owner of a Local Dev stack; hosted and preview stacks have none. */
export function localDevelopmentOwner(identity: DevelopmentIdentity | undefined): string | undefined {
  return identity && "runId" in identity && !("generation" in identity) ? identity.owner : undefined;
}

/** The URL and environment contract are necessary but not sufficient. The
 * database itself must confirm the generation before any API/background work
 * starts, including if someone manually changes Railway variables. */
export async function assertHostedDatabaseOwnership(pool: Pick<pg.Pool, "query">, identity: HostedDevelopmentIdentity): Promise<void> {
  try {
    const result = await pool.query<{ owner: string; generation: string }>("SELECT owner, generation FROM zeros_development_identity");
    if (result.rows.length !== 1 || result.rows[0]?.owner !== identity.owner || result.rows[0]?.generation !== identity.generation) throw new Error();
    const authority = await pool.query("SELECT rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,pg_has_role(current_user,'postgres','MEMBER') AS admin,has_schema_privilege(current_user,'public','CREATE') AS ddl FROM pg_roles WHERE rolname=current_user");
    if (authority.rows.length !== 1 || Object.values(authority.rows[0]).some(value => value !== false)) throw new Error();
  } catch { throw new Error("Hosted Dev database ownership or runtime privileges do not match this generation"); }
}

export function developmentIdentity(env: NodeJS.ProcessEnv): DevelopmentIdentity | undefined {
  if (env.ZEROS_DEV_ENVIRONMENT === "preview") return previewDevelopmentIdentity(env);
  return env.ZEROS_DEV_ENVIRONMENT === "hosted" ? hostedDevelopmentIdentity(env) : localDevelopmentIdentity(env);
}

/** The exact preview contract Zeros Internal deploys. Anything else, including
 * a migration credential or an Ops origin in the API service, refuses to boot. */
export function previewDevelopmentIdentity(env: NodeJS.ProcessEnv): PreviewDevelopmentIdentity {
  const slot = env.RAILWAY_ENVIRONMENT_NAME ?? "", id = env.ZEROS_PREVIEW_ID ?? "";
  const lease = env.ZEROS_PREVIEW_LEASE ?? "", commit = env.ZEROS_PREVIEW_COMMIT ?? "";
  const routerProof = env.ZEROS_PREVIEW_ROUTER_PROOF ?? "";
  const fail = (): never => { throw new Error("Invalid Zeros Dev preview environment; expected the exact preview contract"); };
  if (env.ZEROS_DEV_ENVIRONMENT !== "preview" || !env.RAILWAY_PROJECT_ID || !/^[a-z0-9]{8}$/.test(id) ||
      !(/^zd-[1-9][0-9]?$/.test(slot) || slot === `zd-${id}`) || !/^[0-9a-f]{12}$/.test(lease) || !/^[0-9a-f]{40}$/.test(commit) || !/^[0-9a-f]{64}$/.test(routerProof) ||
      env.HOST !== "0.0.0.0" || env.DATABASE_MIGRATIONS_ON_BOOT !== "false" ||
      env.DATABASE_MIGRATION_URL || env.DATABASE_MIGRATION_ROLE || env.OPS_ORIGIN || env.ZEROS_SELF_HOSTED === "true" ||
      env.AUTH_PROVIDER !== "workos" || env.AUTH_AUDIENCE !== PREVIEW_API_ORIGIN ||
      env.APP_ORIGIN !== PREVIEW_APP_ORIGIN || env.INVITE_LINK_BASE !== `${PREVIEW_APP_ORIGIN}/invite`) return fail();
  const url = parseDatabaseTarget(env.DATABASE_URL ?? "");
  if (!url.hostname.endsWith(".pg.psdb.cloud") || url.port !== "5432" || url.pathname !== "/postgres" || !url.password ||
      url.searchParams.get("sslmode") !== "verify-full" || url.searchParams.size !== 1 || url.hash ||
      (env.DATABASE_LISTEN_URL && env.DATABASE_LISTEN_URL !== env.DATABASE_URL)) return fail();
  return { kind: "preview", id, slot, lease, commit };
}

/** Requests reach a preview only through the router, which states the lease it
 *  read from `/p/<slot>/<lease>/`. A client of an earlier lease of the slot,
 *  or a request to the Railway domain directly, is refused. Liveness stays open
 *  for Railway's healthcheck and Zeros Internal's readiness poll. */
export function previewLeaseAccepted(identity: DevelopmentIdentity | undefined, path: string, lease: string | null | undefined): boolean {
  if (!identity || !("kind" in identity) || identity.kind !== "preview") return true;
  return path === "/healthz" || lease === identity.lease;
}

export function hostedDevelopmentIdentity(env: NodeJS.ProcessEnv, build = DEVELOPMENT_BUILD): HostedDevelopmentIdentity {
  const owner = env.ZEROS_DEV_OWNER ?? "", generation = env.ZEROS_DEV_GENERATION ?? "";
  const domain = env.ZEROS_DEV_DOMAIN ?? "", authEnvironment = env.ZEROS_DEV_AUTH_ENVIRONMENT ?? "dev";
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
  const digest = /^[a-f0-9]{64}$/;
  // Both names are persisted provider contracts. Keep existing generations
  // valid while new launches use the compact name accepted by Railway.
  const railwayNames = [`dev-${owner}-${generation.replaceAll("-", "")}`,
    `dev-${owner.slice(0, 12)}-${createHash("sha256").update(generation).digest("hex").slice(0, 14)}`];
  const fail = (): never => { throw new Error("Invalid hosted Dev identity; expected the exact workspace, source artifact and isolated database role"); };
  if (env.ZEROS_DEV_ENVIRONMENT !== "hosted" || !/^[a-f0-9]{24}$/.test(owner) || !uuid.test(generation) ||
      !uuid.test(env.ZEROS_DEV_RUN_ID ?? "") || !uuid.test(env.RAILWAY_PROJECT_ID ?? "") ||
      !uuid.test(env.RAILWAY_ENVIRONMENT_ID ?? "") || env.RAILWAY_PROJECT_ID !== env.ZEROS_DEV_RAILWAY_PROJECT_ID ||
      env.RAILWAY_ENVIRONMENT_ID !== env.ZEROS_DEV_RAILWAY_ENVIRONMENT_ID ||
      !railwayNames.includes(env.RAILWAY_ENVIRONMENT_NAME ?? "") ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain) || domain.length > 180 ||
      env.HOST !== "0.0.0.0" || env.DATABASE_MIGRATIONS_ON_BOOT !== "false" ||
      env.DATABASE_MIGRATION_URL || env.DATABASE_MIGRATION_ROLE || env.ZEROS_SELF_HOSTED === "true" ||
      env.OPS_ORIGIN || !["dev", "alpha"].includes(authEnvironment) || env.AUTH_PROVIDER !== "workos" ||
      env.AUTH_AUDIENCE !== (authEnvironment === "alpha" ? "https://api-alpha.zeros.build" : `https://api-dev.${domain}`) ||
      env.APP_ORIGIN !== `https://app-dev-${owner}.${domain}` || env.INVITE_LINK_BASE !== `${env.APP_ORIGIN}/invite` ||
      !build || !digest.test(build.sourceSha256) || !digest.test(build.workerInputsSha256) ||
      env.ZEROS_DEV_SOURCE_SHA256 !== build.sourceSha256 || env.ZEROS_DEV_WORKER_INPUTS_SHA256 !== build.workerInputsSha256) return fail();
  const url = parseDatabaseTarget(env.DATABASE_URL ?? "");
  if (!url.hostname.endsWith(".pg.psdb.cloud") || url.port !== "5432" || url.pathname !== "/postgres" || !url.password ||
      url.hostname !== env.ZEROS_DEV_DATABASE_HOST || decodeURIComponent(url.username) !== env.ZEROS_DEV_DATABASE_USER ||
      !/^pscale_api_[A-Za-z0-9_]+\.[a-z0-9]+$/.test(decodeURIComponent(url.username)) ||
      url.searchParams.get("sslmode") !== "verify-full" || url.searchParams.size !== 1 ||
      (env.DATABASE_LISTEN_URL && env.DATABASE_LISTEN_URL !== env.DATABASE_URL)) return fail();
  return { owner, runId: env.ZEROS_DEV_RUN_ID!, generation, sourceSha256: build.sourceSha256, workerInputsSha256: build.workerInputsSha256 };
}

/** Local Dev is an explicit deployment identity; it cannot turn a Railway
 * release into an arbitrary-origin installation or migrate a hosted database. */
export function localDevelopmentIdentity(env: NodeJS.ProcessEnv): LocalDevelopmentIdentity | undefined {
  if (env.ZEROS_DEV_ENVIRONMENT === undefined) return undefined;
  const owner = env.ZEROS_DEV_OWNER ?? "", runId = env.ZEROS_DEV_RUN_ID ?? "", domain = env.ZEROS_DEV_DOMAIN ?? "";
  const authEnvironment = env.ZEROS_DEV_AUTH_ENVIRONMENT ?? "dev";
  const fail = (): never => { throw new Error("Invalid local Dev environment; expected an isolated loopback backend and workspace database"); };
  if (env.ZEROS_DEV_ENVIRONMENT !== "local" || env.RAILWAY_PROJECT_ID || env.ZEROS_SELF_HOSTED === "true" ||
      !/^[a-f0-9]{24}$/.test(owner) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(runId) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/.test(domain) ||
      env.HOST !== "127.0.0.1" || env.DATABASE_MIGRATIONS_ON_BOOT !== "false" ||
      env.DATABASE_MIGRATION_URL || env.DATABASE_MIGRATION_ROLE ||
      !["dev", "alpha"].includes(authEnvironment) || env.AUTH_PROVIDER !== "workos" ||
      env.AUTH_AUDIENCE !== (authEnvironment === "alpha" ? "https://api-alpha.zeros.build" : `https://api-dev.${domain}`) ||
      env.APP_ORIGIN !== `https://app-dev-${owner}.${domain}`) return fail();
  const url = parseDatabaseTarget(env.DATABASE_URL ?? "");
  if (url.hostname !== "127.0.0.1" || url.pathname !== `/zeros_dev_${owner}` ||
      url.username !== "zeros_dev_runtime" || !url.password || url.search || url.hash ||
      (env.DATABASE_LISTEN_URL && env.DATABASE_LISTEN_URL !== env.DATABASE_URL)) return fail();
  return { owner, runId };
}

/** The Dev router cannot trust a Railway domain by name: after a preview is
 * deleted anyone can claim it, and the lease is public. Zeros Internal gives
 * each lease a secret proof, HMAC(router secret, "<slot>.<lease>"); the router
 * sends a fresh challenge and forwards credentials only to a backend that can
 * answer it. The proof itself is never published. */
export const PREVIEW_ROUTER_CHALLENGE_HEADER = "x-zeros-router-challenge";
export function previewRouterProof(env: NodeJS.ProcessEnv): string | undefined {
  return env.ZEROS_DEV_ENVIRONMENT === "preview" ? previewDevelopmentIdentity(env) && env.ZEROS_PREVIEW_ROUTER_PROOF : undefined;
}
export function previewRouterAnswer(proof: string | undefined, challenge: string | null | undefined): string | undefined {
  if (!proof || !challenge || !/^[0-9a-f]{32}$/.test(challenge)) return undefined;
  return createHmac("sha256", Buffer.from(proof, "hex")).update(challenge).digest("hex");
}
/** Constant-time comparison for callers that verify an answer. */
export function sameRouterAnswer(left: string, right: string): boolean {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}
