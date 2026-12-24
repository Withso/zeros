import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../authz.js";
import { CloudGithubConnections } from "../cloud/github-connections.js";
import { CloudGithubConnectionStore } from "../cloud/github-connections-store.js";
import { ed25519Verified } from "../cloud/local-commands/machines.js";
import type { GithubBackendConfig } from "../config.js";
import { withSystemTx } from "../db.js";
import { githubRateLimit } from "../github-availability.js";
import { rateLimit } from "../ratelimit.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import { RemoteSignedTextSchema, type SignedText } from "./directory-contract.js";
import {
  REMOTE_GITHUB_INTENT_AGE_MS, REMOTE_GITHUB_TOKEN_MS, RemoteGithubIntentSchema, RemoteGithubRequestSchema,
  remoteGithubSigned, RemotePullRequestLookSchema, remotePullRequestText, type RemoteGithubReply, type RemotePullRequest, type RemotePullRequestLook, type RemotePullRequestState,
} from "./github-contract.js";
import { cloudGithubUnavailableReason } from "../cloud/github-failure.js";
import { GithubRevocations } from "./github-revocations.js";
import { remoteAccessPaused, requireNotPaused } from "./pause.js";
import { MAY_CONNECT, staffOnly } from "./staff.js";

type Config = Pick<GithubBackendConfig, "appId" | "apiBaseUrl" | "clientId" | "clientSecret">;
type Connection = (userId: string, orgId: string | null) => Promise<{ accessToken: string; assertCurrent(): Promise<void> } | null>;
type Refusal = Extract<RemoteGithubReply, { state: "refused" }>["reason"];
const invalid = () => new HttpError(403, "invalid_proof", "Access was not signed for this computer");
const signIn = () => new HttpError(401, "github_authorization_required", "Connect the GitHub App again.");
const unavailable = () => new Error("GitHub unavailable");
const route = "/v1/remote-hosts/github-access";
const pullRequest = z.object({ number: z.int().positive() });
const pullRequests = z.array(z.object({
  number: z.int().positive(), state: z.enum(["open", "closed"]), draft: z.boolean().optional(), merged_at: z.string().nullable(),
  head: z.object({ repo: z.object({ full_name: z.string() }).nullable() }),
})).max(30);
const validation = z.object({
  message: z.string().optional(), errors: z.array(z.union([z.string(), z.object({ field: z.string().nullish(), code: z.string().nullish(), message: z.string().nullish() })])).optional(),
});
const repository = z.object({ id: z.int().positive(), full_name: z.string() });
const credential = z.object({ token: z.string().regex(/^[A-Za-z0-9_.-]{10,2048}$/), expires_at: z.string().nullish() });

/** Why GitHub refused, for the server's log. Its words can quote the branches, the repository and the text, so those go. */
function logRefusal(answer: unknown, project: string, { head, base, title, body }: RemotePullRequest) {
  const { data } = validation.safeParse(answer), errors = (data?.errors ?? []).map(error => typeof error === "string" ? { message: error } : error);
  const why = errors.length ? errors.map(error => [error.field, error.code, error.message].filter(Boolean).join(" ")).join("; ") : data?.message ?? "no reason";
  const quoted = [project, ...project.split("/"), head, base, title, body].filter(Boolean).sort((a, b) => b.length - a.length);
  const said = why.replace(new RegExp(quoted.map(word => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|"), "gi"), "…").replace(/[^\x20-\x7e…]+/g, " ").slice(0, 200);
  console.warn("[remote-machines] pull_request_refused: " + said);
}

function parse<T>(schema: z.ZodType<T>, payload: string) {
  try { return schema.parse(JSON.parse(payload)); } catch { throw invalid(); }
}

export function remoteGithub(pool: pg.Pool, keys: CloudAgentCredentialKeys, config: GithubBackendConfig) {
  const connections = new CloudGithubConnections(
    new CloudGithubConnectionStore(pool, keys, { accountConnection: config.accountConnection === true }), config);
  /** They chose another way for this team, or stopped using GitHub there. Nothing chosen isn't a no: each push is their own press. */
  const declined = async (userId: string, orgId: string) => {
    const { rows: [chosen] } = await withSystemTx(pool, tx => tx.query<{ selected_method: string | null }>(
      "SELECT selected_method FROM cloud_github_selections WHERE org_id=$1 AND owner_user_id=$2", [orgId, userId]));
    return !!chosen && chosen.selected_method !== "github-app";
  };
  return new RemoteGithubAccess(pool, keys, config, async (userId, orgId) => {
    if (orgId && await declined(userId, orgId)) return null;
    if (orgId && !connections.store.accountConnection) {
      const scope = { userId, organizationId: orgId };
      if ((await connections.store.status(scope)).selectedMethod !== "github-app") return null;
      const selected = await connections.access(scope);
      return selected.material.method === "github-app"
        ? { accessToken: selected.material.accessToken, assertCurrent: selected.assertCurrent } : null;
    }
    // Their account's connection, as their own Mac uses it: it needs neither Pro nor Cloud.
    const { accessToken, connectionId } = await connections.accountToken(userId);
    return { accessToken, assertCurrent: async () => {
      const now = await connections.accountConnection(userId);
      if (!("connectionId" in now) || now.connectionId !== connectionId || (orgId && await declined(userId, orgId))) throw signIn();
    } };
  });
}

export class RemoteGithubAccess {
  readonly revocations: GithubRevocations;

  constructor(readonly pool: pg.Pool, keys: CloudAgentCredentialKeys, private readonly config: Config,
    private readonly connection: Connection, private readonly fetcher: typeof fetch = fetch) {
    this.revocations = new GithubRevocations(pool, keys, token => this.revoke(token));
  }

  private async application(method: "POST" | "DELETE", body: object) {
    const { apiBaseUrl, clientId, clientSecret } = this.config;
    const url = apiBaseUrl + "/applications/" + encodeURIComponent(clientId) + "/token" + (method === "POST" ? "/scoped" : "");
    return this.fetcher(url, { method, redirect: "error", signal: AbortSignal.timeout(8_000),
      headers: { authorization: "Basic " + Buffer.from(clientId + ":" + clientSecret).toString("base64"),
        accept: "application/vnd.github+json", "content-type": "application/json" }, body: JSON.stringify(body) });
  }

  private async revoke(token: string) {
    const response = await this.application("DELETE", { access_token: token });
    await response.body?.cancel();
    return response.status === 204 || response.status === 404;
  }

  private async answer(response: Response) {
    if (response.status === 200) {
      const body = await boundedJson(response, 128 * 1024, AbortSignal.timeout(5_000));
      if (!body || typeof body !== "object") throw unavailable();
      return body;
    }
    if (await githubRateLimit(response)) throw unavailable();
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401) throw signIn();
    if (response.status === 301 || response.status === 403 || response.status === 404) return null;
    throw unavailable();
  }

  private member(machineId: string, deviceKey: string) {
    return withSystemTx(this.pool, async tx => {
      await requireNotPaused(tx);
      return (await tx.query<{ user_id: string; org_id: string | null; allowed: boolean }>(`
      SELECT d.user_id, m.org_id, (m.owner_user_id=d.user_id OR EXISTS (
        SELECT 1 FROM remote_machine_projects a
          JOIN cloud_projects c ON c.id=a.project_id AND c.org_id=m.org_id AND c.level='organization'
        WHERE a.machine_id=m.id AND a.user_id=d.user_id AND 'push-publish'=ANY(a.capabilities)
      )) IS TRUE AS allowed FROM remote_machine_devices d
        JOIN remote_machines m ON m.id=d.machine_id AND m.released_at IS NULL
        JOIN remote_machine_people p ON p.machine_id=m.id AND p.user_id=d.user_id
        JOIN users u ON u.id=d.user_id AND u.deleted_at IS NULL AND u.auth_status='active' AND ${MAY_CONNECT("u")}
      WHERE m.id=$1 AND d.device_key=$2 AND (m.owner_user_id=d.user_id OR EXISTS (
        SELECT 1 FROM organizations o JOIN organization_members om ON om.org_id=o.id AND om.user_id=d.user_id
        WHERE o.id=m.org_id AND o.deleted_at IS NULL
      ))`, [machineId,deviceKey])).rows[0];
    });
  }

  private async workflows(token: string, owner: string): Promise<boolean> {
    for (let page = 1; page <= 100; page++) {
      const response = await this.fetcher(this.config.apiBaseUrl + "/user/installations?per_page=100&page=" + page, {
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" },
        redirect: "error", signal: AbortSignal.timeout(8_000),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        if (response.status === 401) throw signIn();
        throw unavailable();
      }
      const data = z.object({ total_count: z.int().nonnegative(), installations: z.array(z.object({
        app_id: z.int(), account: z.object({ login: z.string() }).nullable(), permissions: z.object({ workflows: z.string().optional() }),
      })) }).parse(await this.answer(response));
      const installation = data.installations.find(row => row.app_id === this.config.appId &&
        row.account?.login.toLowerCase() === owner.toLowerCase());
      if (installation) return installation.permissions.workflows === "write";
      if (page * 100 >= data.total_count) return false;
    }
    throw unavailable();
  }

  /** Opens it as the person, or finds the one this branch already has. */
  private async openPullRequest(token: string, project: string, asked: RemotePullRequest): Promise<RemoteGithubReply> {
    const pulls = this.config.apiBaseUrl + "/repos/" + project + "/pulls";
    const headers = { authorization: "Bearer " + token, accept: "application/vnd.github+json", "content-type": "application/json" };
    const opened = (number: number, existing: boolean): RemoteGithubReply =>
      ({ state: "pull-request", number, url: "https://github.com/" + project + "/pull/" + number, existing });
    const find = async () => {
      const body = await this.answer(await this.fetcher(pulls + "?state=open&per_page=1&head=" + encodeURIComponent(project.split("/")[0] + ":" + asked.head),
        { headers, redirect: "manual", signal: AbortSignal.timeout(8_000) }));
      return body === null ? null : z.array(pullRequest).max(1).parse(body)[0]?.number;
    };
    const before = await find();
    if (before === null) return { state: "refused", reason: "repository-refused" };
    if (before) return opened(before, true);
    let response: Response | null = null;
    try {
      response = await this.fetcher(pulls, { method: "POST", headers, redirect: "manual", signal: AbortSignal.timeout(15_000), body: JSON.stringify(asked) });
      if (response.status === 201) return opened(pullRequest.parse(await boundedJson(response, 1024 * 1024, AbortSignal.timeout(5_000))).number, false);
    } catch { /* GitHub may have opened it all the same. */ }
    if (response && response.status >= 400 && response.status < 500 && response.status !== 422) {
      await this.answer(response);
      return { state: "refused", reason: "pull-request-refused" };
    }
    const said = response?.status === 422 ? await boundedJson(response, 64 * 1024, AbortSignal.timeout(5_000)).catch(() => null) : undefined;
    if (said !== undefined) logRefusal(said, project, asked);
    if (/No commits between/i.test(JSON.stringify(said) ?? "")) return { state: "refused", reason: "pull-request-empty" };
    const after = await find();
    if (after) return opened(after, response?.status === 422);
    if (response?.status === 422) return { state: "refused", reason: "pull-request-refused" };
    throw unavailable();
  }

  /** The pull request of one of their workspaces' branches, seen as this person, on a computer they may use now. Nothing of it is kept. */
  async pullRequest(userId: string, { hostId, project, head }: RemotePullRequestLook): Promise<RemotePullRequestState> {
    const machine = await withSystemTx(this.pool, async tx => (await tx.query<{ org_id: string | null }>(`
      SELECT m.org_id FROM remote_machines m JOIN remote_machine_people p ON p.machine_id=m.id AND p.user_id=$2
        JOIN users u ON u.id=$2 AND u.deleted_at IS NULL AND u.auth_status='active'
      WHERE m.host_id=$1 AND m.released_at IS NULL AND (m.owner_user_id=$2 OR EXISTS (
        SELECT 1 FROM organizations o JOIN organization_members om ON om.org_id=o.id AND om.user_id=$2
        WHERE o.id=m.org_id AND o.deleted_at IS NULL
      )) LIMIT 1`, [hostId,userId])).rows[0]);
    if (!machine) throw new HttpError(404, "not_found", "Not found");
    const refused = () => new HttpError(409, "github_refused", "GitHub doesn't show this repository to you.");
    try {
      const github = await this.connection(userId, machine.org_id);
      if (!github) throw refused();
      const response = await this.fetcher(this.config.apiBaseUrl + "/repos/" + project + "/pulls?state=all&head=" + encodeURIComponent(project.split("/")[0] + ":" + head) +
        "&sort=created&direction=desc&per_page=30", { headers: { authorization: "Bearer " + github.accessToken, accept: "application/vnd.github+json" },
        redirect: "manual", signal: AbortSignal.timeout(8_000) });
      const body = await this.answer(response);
      if (body === null) throw refused();
      await github.assertCurrent();
      // A fork of the same owner can have a branch of this name too.
      const own = pullRequests.parse(body).filter(row => row.head.repo?.full_name.toLowerCase() === project.toLowerCase());
      const found = own.find(row => row.state === "open") ?? own[0];
      return { pullRequest: found ? { number: found.number, state: found.state === "open" ? (found.draft ? "draft" : "open") : found.merged_at ? "merged" : "closed" } : null };
    } catch (error) {
      // Never GitHub's own 401: here it would read as this person's sign-in to Zeros.
      if (error instanceof HttpError && error.code === "github_refused" || !["unavailable", "rate-limited"].includes(cloudGithubUnavailableReason(error))) throw refused();
      throw new HttpError(503, "unavailable", "Try again");
    }
  }

  async access(signed: SignedText): Promise<RemoteGithubReply> {
    const request = parse(RemoteGithubRequestSchema, signed.payload);
    const { hostId, profileId, intent } = request;
    const machine = await withSystemTx(this.pool, async tx => (await tx.query<{ id: string; host_key: string }>(
      "SELECT id,host_key FROM remote_machines WHERE host_id=$1 AND profile_id=$2 AND released_at IS NULL", [hostId,profileId])).rows[0]);
    if (!machine || !ed25519Verified(machine.host_key, remoteGithubSigned("request", signed.payload), signed.signature)) throw invalid();
    if (!ed25519Verified(intent.deviceKey, remoteGithubSigned("intent", intent.payload), intent.signature)) throw invalid();
    const asked = parse(RemoteGithubIntentSchema, intent.payload);
    if (asked.hostId !== hostId || asked.profileId !== profileId) throw invalid();
    const { pullRequest } = request;
    if ((pullRequest && createHash("sha256").update(remotePullRequestText(pullRequest)).digest("base64url")) !== asked.pullRequest) throw invalid();
    const claim = createHash("sha256").update(intent.deviceKey + "/" + asked.operationId).digest();
    const person = await this.member(machine.id, intent.deviceKey);
    const push = asked.use === "push", writes = push || !!pullRequest;
    const claimed = await withSystemTx(this.pool, async tx => {
      const saved = await tx.query(`INSERT INTO remote_github_claims(claim,expires_at)
        VALUES ($1,clock_timestamp() + $2::interval) ON CONFLICT DO NOTHING`, [claim,writes ? "30 days" : "1 hour"]);
      if (!saved.rowCount) return false;
      if (writes) await tx.query(`INSERT INTO remote_github_access (claim,machine_id,user_id,result)
        VALUES ($1,$2,$3,'unavailable')`, [claim,machine.id,person?.user_id ?? null]);
      return true;
    });
    if (!claimed) throw new HttpError(409, "operation_used", "This operation was already answered");
    const record = (result: Refusal | "issued") => writes && withSystemTx(this.pool, async tx => {
      await tx.query("UPDATE remote_github_access SET result=$2 WHERE claim=$1", [claim,result.startsWith("pull-request") ? "repository-refused" : result]);
    });
    const refused = async (reason: Refusal): Promise<RemoteGithubReply> => {
      await record(reason);
      return { state: "refused", reason };
    };
    if (Math.abs(asked.at - Date.now()) > REMOTE_GITHUB_INTENT_AGE_MS) return refused("device-clock-wrong");
    if (!person) return refused("not-a-member");
    if (!person.allowed) return refused("not-allowed");
    try {
      const github = await this.connection(person.user_id,person.org_id);
      if (!github) return refused("github-app-required");
      const changed = async () => {
        const current = await this.member(machine.id,intent.deviceKey);
        return current?.user_id !== person.user_id ? "not-a-member" : !current.allowed ? "not-allowed" : null;
      };
      const readRepository = (token: string) => this.fetcher(this.config.apiBaseUrl + "/repos/" + asked.project, {
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" },
        redirect: "manual", signal: AbortSignal.timeout(8_000),
      });
      const inspect = async (response: Response) => {
        const body = await this.answer(response);
        if (body === null) return null;
        const repo = repository.parse(body);
        return repo.full_name.toLowerCase() === asked.project.toLowerCase() ? repo.id : null;
      };
      const repo = await inspect(await readRepository(github.accessToken));
      if (!repo) return refused("repository-refused");
      if (writes) await withSystemTx(this.pool, async tx => {
        await tx.query("UPDATE remote_github_access SET repository_id=$2 WHERE claim=$1", [claim,repo]);
      });
      const [target, name] = asked.project.split("/");
      const workflows = push && await this.workflows(github.accessToken, target!);
      await github.assertCurrent();
      const before = await changed();
      if (before) return refused(before);
      if (Math.abs(asked.at - Date.now()) > REMOTE_GITHUB_INTENT_AGE_MS) return refused("device-clock-wrong");
      const started = Date.now();
      const scoped = await this.application("POST", { access_token: github.accessToken, target, repositories: [name],
        permissions: { metadata: "read", ...(pullRequest ? { contents: "read", pull_requests: "write" } : { contents: push ? "write" : "read", ...(workflows && { workflows: "write" }) }) } });
      if (scoped.status === 401) {
        await scoped.body?.cancel();
        throw unavailable();
      }
      // The GitHub App may not open pull requests there.
      if (pullRequest && scoped.status === 422) {
        logRefusal(await boundedJson(scoped, 64 * 1024, AbortSignal.timeout(5_000)).catch(() => null), asked.project, pullRequest);
        return refused("pull-request-refused");
      }
      const answer = await this.answer(scoped);
      if (answer === null) return refused("repository-refused");
      const { token, expires_at } = credential.parse(answer);
      if (token === github.accessToken) throw unavailable();
      // Leave time for retries before the ten-minute limit. Never send a token until its cleanup survives a restart.
      const deadline = started + REMOTE_GITHUB_TOKEN_MS - 90_000;
      const naturalExpiry = expires_at ? Date.parse(expires_at) : NaN;
      const expiresAt = Number.isFinite(naturalExpiry) ? naturalExpiry : Date.now() + 8 * 60 * 60_000;
      try {
        await this.revocations.keep(claim, token, deadline, expiresAt);
      } catch {
        await this.revoke(token).catch(() => false);
        throw unavailable();
      }
      // A new scoped token can take a few seconds to reach GitHub's repository servers.
      const until = performance.now() + 10_000;
      let response = await readRepository(token);
      while (response.status === 401) {
        await response.body?.cancel();
        const remaining = until - performance.now();
        if (remaining <= 0) throw unavailable();
        await delay(Math.min(1_000, Math.ceil(remaining)));
        await github.assertCurrent();
        const lost = await changed();
        if (lost) return refused(lost);
        if (Date.now() >= Math.min(deadline, expiresAt)) throw unavailable();
        response = await readRepository(token);
      }
      if (await inspect(response) !== repo) return refused("repository-refused");
      await github.assertCurrent();
      const after = await changed();
      if (after) return refused(after);
      if (pullRequest) try {
        const reply = await this.openPullRequest(token, asked.project, pullRequest);
        if (reply.state === "refused") return refused(reply.reason);
        await record("issued");
        return reply;
      } finally { await this.revoke(token).catch(() => false); }
      const expiresInMs = Math.min(deadline, expiresAt) - Date.now();
      if (!(expiresInMs > 0)) throw unavailable();
      await record("issued");
      return { state: "token", token, expiresInMs };
    } catch (error) {
      if (error instanceof HttpError && error.code === remoteAccessPaused().code) throw error;
      switch (cloudGithubUnavailableReason(error)) {
        case "connection-required":
        case "connection-expired":
        case "installation-required":
          return refused("github-app-required");
        case "installation-suspended":
        case "access-denied":
        case "sso-required":
          return refused("repository-refused");
        default:
          throw unavailable();
      }
    }
  }
}

/** For signed-in people, so mounted after authentication. */
export function pullRequestRoute(access: Pick<RemoteGithubAccess, "pool" | "pullRequest">) {
  const app = new Hono();
  const path = "/v1/remote-hosts/pull-request";
  app.use(path, rateLimit("remote-pull-request", 120, 60_000));
  app.post(path, async c => {
    c.header("Cache-Control", "no-store");
    try {
      const look = RemotePullRequestLookSchema.safeParse(await boundedJson(c.req.raw, 4096, AbortSignal.timeout(5_000)).catch(() => null));
      if (!look.success) return c.json({ error: { code: "invalid_request", message: "Invalid request" } }, 400);
      return c.json(await access.pullRequest(c.get("user").id, look.data));
    } catch (error) {
      if (error instanceof HttpError) return c.json({ error: { code: error.code, message: error.message } }, error.status);
      return c.json({ error: { code: "unavailable", message: "Try again" } }, 503);
    }
  });
  return staffOnly(access.pool, app, []);
}

export function githubRoute(access: RemoteGithubAccess) {
  const app = new Hono();
  app.use(route, rateLimit("remote-github", 120, 60_000, c => {
    const ip = c.req.header("X-Real-IP")?.trim() ?? "";
    return isIP(ip) ? ip : "unknown";
  }));
  app.post(route, async c => {
    c.header("Cache-Control", "no-store");
    try {
      const signed = RemoteSignedTextSchema.safeParse(await boundedJson(c.req.raw, 64 * 1024, AbortSignal.timeout(5_000)).catch(() => null));
      if (!signed.success) return c.body(null,400);
      return c.json(await access.access(signed.data));
    } catch (error) {
      if (error instanceof HttpError && error.code === "invalid_proof") return c.body(null,403);
      if (error instanceof HttpError && error.code === "operation_used") return c.body(null,409);
      if (error instanceof HttpError && error.code === remoteAccessPaused().code) return c.json({ error: { code: error.code, message: error.message } },503);
      return c.body(null,503);
    }
  });
  return app;
}
