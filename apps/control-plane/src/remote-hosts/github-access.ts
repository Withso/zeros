import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { Hono, type Context } from "hono";
import type pg from "pg";
import { z } from "zod";
import type { CloudAgentCredentialKeys } from "../agent-credentials/agent-credential-envelope.js";
import { HttpError } from "../authz.js";
import { sourceFailure } from "../cloud/github-connection-routes.js";
import { CloudGithubConnections, readGithubIssueSource, readGithubSources } from "../cloud/github-connections.js";
import { CloudGithubConnectionStore } from "../cloud/github-connections-store.js";
import { CloudGithubHttp, resolveCloudGithubRepository } from "../cloud/github-http.js";
import { ed25519Verified } from "../cloud/local-commands/machines.js";
import type { GithubBackendConfig } from "../config.js";
import { withSystemTx } from "../db.js";
import { GithubBackoff, githubRateLimit } from "../github-availability.js";
import { rateLimit } from "../ratelimit.js";
import { boundedJson } from "../zeros-dev-auth-workos.js";
import { RemoteSignedTextSchema, type SignedText } from "./directory-contract.js";
import {
  REMOTE_GITHUB_INTENT_AGE_MS, REMOTE_GITHUB_STANDING_MS, REMOTE_GITHUB_TOKEN_MS, RemoteGithubIntentSchema, RemoteGithubRequestSchema,
  RemoteGithubSourcesLookSchema, remoteGithubSigned, RemoteGithubStandingSchema, RemoteGithubUseSchema, RemotePullRequestActionSchema, RemotePullRequestLookSchema, remotePullRequestText, type RemoteGithubReply,
  type RemoteGithubSourcesLook, type RemoteGithubSwitch, type RemoteGithubUseReply, type RemotePullRequest, type RemotePullRequestLook, type RemotePullRequestState, type RemoteSignedIntent,
} from "./github-contract.js";
import { CloudGithubSourceBranchesSchema, CloudGithubSourcePullRequestsSchema } from "../cloud/github-connection-contract.js";
import { GithubIssueListSchema, GithubIssueSchema } from "../cloud/github-issues.js";
import { cloudGithubUnavailableReason } from "../cloud/github-failure.js";
import { GITHUB_OFF, GithubRevocations, STANDING_DEVICE, type StandsOn } from "./github-revocations.js";
import { remoteAccessPaused, requireNotPaused } from "./pause.js";
import { actOnPullRequest, PUBLISHES, usedComputer } from "./pull-request-actions.js";
import { MAY_CONNECT, staffOnly } from "./staff.js";

type Config = Pick<GithubBackendConfig, "appId" | "apiBaseUrl" | "clientId" | "clientSecret">;
/** `connectionId`: the account's saved connection, whose end also ends what hangs on it. */
type Connection = (userId: string, orgId: string | null) => Promise<{ accessToken: string; connectionId?: string; assertCurrent(): Promise<void> } | null>;
type Refusal = Extract<RemoteGithubReply, { state: "refused" }>["reason"];
type UseRefusal = Extract<RemoteGithubUseReply, { state: "refused" }>["reason"];
type Level = "read" | "write";
/** One access for one repository: for whom, with which rights there, and what may have changed by the time it is there. */
interface Asked<R extends string> {
  claim: Buffer; project: string; userId: string; orgId: string | null;
  /** For a push to this branch alone, which GitHub's default one never is. */
  branch?: string | undefined;
  /** Whether it has a row in remote_github_access. */
  records: boolean;
  /** The rights to ask for. Null: the App isn't installed there. */
  rights(token: string, owner: string): Promise<Record<string, Level> | null>;
  /** Why they may not have it any more. `before`: GitHub hasn't been asked yet. */
  lost(before: boolean): Promise<R | null>;
  /** GitHub doesn't give these rights there (422). */
  unfit?(response: Response): Promise<R>;
  standsOn?: StandsOn;
}
const invalid = () => new HttpError(403, "invalid_proof", "Access was not signed for this computer");
const used = () => new HttpError(409, "operation_used", "This operation was already answered");
const signIn = () => new HttpError(401, "github_authorization_required", "Connect the GitHub App again.");
const unavailable = () => new Error("GitHub unavailable");
const route = "/v1/remote-hosts/github-access", useRoute = "/v1/remote-hosts/github-use", switchRoute = "/v1/remote-hosts/github";
const pullRequest = z.object({ number: z.int().positive() });
const pullRequests = z.array(z.object({
  number: z.int().positive(), state: z.enum(["open", "closed"]), draft: z.boolean().optional(), merged_at: z.string().nullable(),
  head: z.object({ repo: z.object({ full_name: z.string() }).nullable() }),
})).max(30);
const validation = z.object({
  message: z.string().optional(), errors: z.array(z.union([z.string(), z.object({ field: z.string().nullish(), code: z.string().nullish(), message: z.string().nullish() })])).optional(),
});
const repository = z.object({ id: z.int().positive(), full_name: z.string(), default_branch: z.string().optional() });
const installed = z.object({ total_count: z.int().nonnegative(), installations: z.array(z.object({
  app_id: z.int(), account: z.object({ login: z.string() }).nullable(), permissions: z.record(z.string(), z.string().optional()),
})) });
/** What `git` and `gh` get on a person's own computer, for its one repository: what a Cloud workspace may do there. */
const STANDING_RIGHTS: Record<string, Level> = { metadata: "read", checks: "read", statuses: "read", deployments: "read",
  contents: "write", pull_requests: "write", workflows: "write", actions: "write", issues: "write" };
/** A computer that keeps asking is broken, or somebody else's by now: this many in an hour are far more than its work needs. */
const USES_AN_HOUR = 240;
const credential = z.object({ token: z.string().regex(/^[A-Za-z0-9_.-]{10,2048}$/), expires_at: z.string().nullish() });

/** Why GitHub refused, for the server's log. Its words can quote the branches, the repository and the text, so those go. */
function logRefusal(answer: unknown, project: string, { head, base, title, body }: RemotePullRequest) {
  const { data } = validation.safeParse(answer), errors = (data?.errors ?? []).map(error => typeof error === "string" ? { message: error } : error);
  const why = errors.length ? errors.map(error => [error.field, error.code, error.message].filter(Boolean).join(" ")).join("; ") : data?.message ?? "no reason";
  const quoted = [project, ...project.split("/"), head, base, title, body].filter(Boolean).sort((a, b) => b.length - a.length);
  const said = why.replace(new RegExp(quoted.map(word => word.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|"), "gi"), "…").replace(/[^\x20-\x7e…]+/g, " ").slice(0, 200);
  console.warn("[remote-machines] pull_request_refused: " + said);
}

const deviceSigned = (context: "intent" | "standing", { payload, deviceKey, signature }: RemoteSignedIntent) => {
  if (!ed25519Verified(deviceKey, remoteGithubSigned(context, payload), signature)) throw invalid();
};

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
    return { accessToken, connectionId, assertCurrent: async () => {
      const now = await connections.accountConnection(userId);
      if (!("connectionId" in now) || now.connectionId !== connectionId || (orgId && await declined(userId, orgId))) throw signIn();
    } };
  });
}

export class RemoteGithubAccess {
  readonly revocations: GithubRevocations;
  /** GitHub counts searches on their own, and a person typing asks for many. */
  private readonly searches = new GithubBackoff();

  constructor(readonly pool: pg.Pool, keys: CloudAgentCredentialKeys, readonly config: Config,
    readonly connection: Connection, readonly fetcher: typeof fetch = fetch) {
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
      return (await tx.query<{ user_id: string; org_id: string | null; allowed: boolean; off: boolean }>(`
      SELECT d.user_id, m.org_id, (m.org_id IS NULL AND ${GITHUB_OFF("d.user_id")}) AS off, ${PUBLISHES("m", "d.user_id")} AS allowed FROM remote_machine_devices d
        JOIN remote_machines m ON m.id=d.machine_id AND m.released_at IS NULL
        JOIN remote_machine_people p ON p.machine_id=m.id AND p.user_id=d.user_id
        JOIN users u ON u.id=d.user_id AND u.deleted_at IS NULL AND u.auth_status='active' AND ${MAY_CONNECT("u")}
      WHERE m.id=$1 AND d.device_key=$2 AND (m.owner_user_id=d.user_id OR EXISTS (
        SELECT 1 FROM organizations o JOIN organization_members om ON om.org_id=o.id AND om.user_id=d.user_id
        WHERE o.id=m.org_id AND o.deleted_at IS NULL
      ))`, [machineId,deviceKey])).rows[0];
    });
  }

  /** What the App may do for this owner. Null: it isn't installed there, or this person doesn't see it. */
  private async installation(token: string, owner: string): Promise<Record<string, string | undefined> | null> {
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
      const data = installed.parse(await this.answer(response));
      const installation = data.installations.find(row => row.app_id === this.config.appId &&
        row.account?.login.toLowerCase() === owner.toLowerCase());
      if (installation) return installation.permissions;
      if (page * 100 >= data.total_count) return null;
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

  /** A computer that this person may use now. */
  private async usable(userId: string, hostId: string) {
    const machine = await withSystemTx(this.pool, tx => usedComputer(tx, userId, hostId));
    if (!machine) throw new HttpError(404, "not_found", "Not found");
    return machine;
  }

  /** The repository's branches, open pull requests or issues, seen as this person, for a new workspace on such a computer. Nothing of it is kept. */
  async sources(userId: string, look: RemoteGithubSourcesLook) {
    const { org_id } = await this.usable(userId, look.hostId), github = await this.connection(userId, org_id).catch((error: unknown) => {
      if (error instanceof HttpError && error.code === signIn().code) return null;
      throw error;
    });
    if (!github) throw new HttpError(409, "github_connection_required", "Connect GitHub to list branches, pull requests and issues.");
    const http = new CloudGithubHttp({ apiBaseUrl: this.config.apiBaseUrl, token: github.accessToken, assertCurrent: github.assertCurrent, fetch: this.fetcher });
    const repository = await resolveCloudGithubRepository(http, { repository: look.project });
    if (look.kind === "issues" && look.search) return this.searches.run(userId, () => readGithubIssueSource(http, repository, { search: look.search }));
    return look.kind === "issues" || look.kind === "issue" ? readGithubIssueSource(http, repository, look) : readGithubSources(http, repository, look.kind);
  }

  /** The pull request of one of their workspaces' branches, seen as this person, on a computer they may use now. Nothing of it is kept. */
  async pullRequest(userId: string, { hostId, project, head }: RemotePullRequestLook): Promise<RemotePullRequestState> {
    const machine = await this.usable(userId, hostId);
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

  private async machine(hostId: string, profileId: string) {
    return withSystemTx(this.pool, async tx => (await tx.query<{ id: string; host_key: string }>(
      "SELECT id,host_key FROM remote_machines WHERE host_id=$1 AND profile_id=$2 AND released_at IS NULL", [hostId,profileId])).rows[0]);
  }

  async access(signed: SignedText): Promise<RemoteGithubReply> {
    const request = parse(RemoteGithubRequestSchema, signed.payload);
    const { hostId, profileId, intent } = request;
    const machine = await this.machine(hostId, profileId);
    if (!machine || !ed25519Verified(machine.host_key, remoteGithubSigned("request", signed.payload), signed.signature)) throw invalid();
    deviceSigned("intent", intent);
    const asked = parse(RemoteGithubIntentSchema, intent.payload);
    if (asked.hostId !== hostId || asked.profileId !== profileId) throw invalid();
    const { pullRequest, branch } = request;
    if (branch && asked.use !== "push") throw invalid();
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
    if (!claimed) throw used();
    const record = async (result: Refusal | "issued") => {
      if (writes) await this.record(claim, result === "default-branch" || result.startsWith("pull-request") ? "repository-refused" : result);
    };
    const refused = async (reason: Refusal): Promise<RemoteGithubReply> => {
      await record(reason);
      return { state: "refused", reason };
    };
    const late = () => Math.abs(asked.at - Date.now()) > REMOTE_GITHUB_INTENT_AGE_MS;
    if (late()) return refused("device-clock-wrong");
    if (!person) return refused("not-a-member");
    if (!person.allowed) return refused("not-allowed");
    if (person.off) return refused("github-app-required");
    return this.issue<RemoteGithubReply, Refusal>({
      claim, project: asked.project, branch, userId: person.user_id, orgId: person.org_id, records: writes,
      rights: async (token, owner) => ({ metadata: "read", ...(pullRequest ? { contents: "read", pull_requests: "write" }
        : { contents: push ? "write" : "read", ...(push && (await this.installation(token, owner))?.workflows === "write" && { workflows: "write" }) }) }),
      lost: async before => {
        const current = await this.member(machine.id,intent.deviceKey);
        return current?.user_id !== person.user_id ? "not-a-member" : !current.allowed ? "not-allowed" : current.off ? "github-app-required"
          : before && late() ? "device-clock-wrong" : null;
      },
      // The GitHub App may not open pull requests there.
      ...(pullRequest && { unfit: async response => {
        logRefusal(await boundedJson(response, 64 * 1024, AbortSignal.timeout(5_000)).catch(() => null), asked.project, pullRequest);
        return "pull-request-refused";
      } }),
    }, refused, async (token, expiresInMs) => {
      if (pullRequest) try {
        const reply = await this.openPullRequest(token, asked.project, pullRequest);
        if (reply.state === "refused") return refused(reply.reason);
        await record("issued");
        return reply;
      } finally { await this.revoke(token).catch(() => false); }
      const left = expiresInMs();
      await record("issued");
      return { state: "token", token, expiresInMs: left };
    });
  }

  /** One access under a person's standing permission, for `git` and `gh` on their own computer. */
  async use(signed: SignedText): Promise<RemoteGithubUseReply> {
    const { hostId, profileId, operationId, at, standing, branch } = parse(RemoteGithubUseSchema, signed.payload);
    const machine = await this.machine(hostId, profileId);
    if (!machine || !ed25519Verified(machine.host_key, remoteGithubSigned("use", signed.payload), signed.signature)) throw invalid();
    deviceSigned("standing", standing);
    const permission = parse(RemoteGithubStandingSchema, standing.payload);
    if (permission.hostId !== hostId || permission.profileId !== profileId) throw invalid();
    const claim = createHash("sha256").update(machine.host_key + "/" + operationId).digest();
    const stands = () => withSystemTx(this.pool, async tx => {
      await requireNotPaused(tx);
      return (await tx.query<{ user_id: string; off: boolean }>(`SELECT d.user_id, ${GITHUB_OFF("d.user_id")} AS off ${STANDING_DEVICE("$1", "$2")}`, [machine.id,standing.deviceKey])).rows[0];
    });
    const person = await stands();
    const refused = async (reason: UseRefusal): Promise<RemoteGithubUseReply> => ({ state: "refused", reason });
    // It hangs on their own list of devices, not only on the signature. An organization's computer has no such permission.
    if (!person) return refused("ended");
    if (Math.abs(at - Date.now()) > REMOTE_GITHUB_INTENT_AGE_MS) return refused("computer-clock-wrong");
    if (permission.at > Date.now() + REMOTE_GITHUB_INTENT_AGE_MS) return refused("device-clock-wrong");
    if (permission.at <= Date.now() - REMOTE_GITHUB_STANDING_MS) return refused("ended");
    if (person.off) return refused("switched-off");
    await withSystemTx(this.pool, async tx => {
      const saved = await tx.query("INSERT INTO remote_github_claims(claim,expires_at) VALUES ($1,clock_timestamp() + interval '1 hour') ON CONFLICT DO NOTHING", [claim]);
      if (!saved.rowCount) throw used();
      const { rows: [hour] } = await tx.query<{ uses: number }>(
        "SELECT count(*)::integer AS uses FROM remote_github_access WHERE machine_id=$1 AND standing AND created_at>clock_timestamp()-interval '1 hour'", [machine.id]);
      if (hour!.uses >= USES_AN_HOUR) throw unavailable();
      await tx.query("INSERT INTO remote_github_access (claim,machine_id,user_id,result,standing) VALUES ($1,$2,$3,'unavailable',true)", [claim,machine.id,person.user_id]);
    });
    return this.issue<RemoteGithubUseReply, UseRefusal>({
      claim, project: permission.project, branch, userId: person.user_id, orgId: null, records: true,
      standsOn: { deviceKey: standing.deviceKey },
      rights: async (token, owner) => {
        const there = await this.installation(token, owner);
        // An installation that allows less, such as only reading issues, gives less instead of nothing.
        const given = Object.entries(STANDING_RIGHTS).flatMap(([name, wanted]): [string, Level][] =>
          there?.[name] === "write" ? [[name, wanted]] : there?.[name] === "read" ? [[name, "read"]] : []);
        // Asked with an empty list, GitHub might give everything that it may.
        return given.length ? Object.fromEntries(given) : null;
      },
      lost: async () => {
        const current = await stands();
        return current?.user_id !== person.user_id ? "ended" : current.off ? "switched-off" : null;
      },
      unfit: async response => { await response.body?.cancel(); return "repository-refused"; },
    }, async reason => {
      await this.record(claim, reason === "default-branch" ? "repository-refused" : reason === "github-app-required" || reason === "repository-refused" ? reason : "not-allowed");
      return refused(reason);
    }, async (token, expiresInMs) => {
      const left = expiresInMs();
      await this.record(claim, "issued");
      return { state: "token", token, expiresInMs: left };
    });
  }

  private async record(claim: Buffer, result: string) {
    await withSystemTx(this.pool, tx => tx.query("UPDATE remote_github_access SET result=$2 WHERE claim=$1", [claim,result]));
  }

  /** Gets one access from GitHub and keeps what will end it, before `give` may hand it on. */
  private async issue<Reply, Reason extends string>(asked: Asked<Reason>, refused: (reason: Reason | "github-app-required" | "repository-refused" | "default-branch") => Promise<Reply>,
    give: (token: string, expiresInMs: () => number) => Promise<Reply>): Promise<Reply> {
    const { claim, project, branch, userId, orgId } = asked, [target, name] = project.split("/") as [string, string];
    try {
      const github = await this.connection(userId,orgId);
      if (!github) return await refused("github-app-required");
      const readRepository = (token: string) => this.fetcher(this.config.apiBaseUrl + "/repos/" + project, {
        headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json" },
        redirect: "manual", signal: AbortSignal.timeout(8_000),
      });
      const inspect = async (response: Response) => {
        const body = await this.answer(response);
        if (body === null) return null;
        const repo = repository.parse(body);
        return repo.full_name.toLowerCase() === project.toLowerCase() ? repo : null;
      };
      const found = await inspect(await readRepository(github.accessToken));
      if (!found) return await refused("repository-refused");
      const repo = found.id;
      if (asked.records) await withSystemTx(this.pool, async tx => {
        await tx.query("UPDATE remote_github_access SET repository_id=$2 WHERE claim=$1", [claim,repo]);
      });
      if (branch && !found.default_branch) throw unavailable();
      if (branch && branch === found.default_branch) return await refused("default-branch");
      const permissions = await asked.rights(github.accessToken, target);
      if (!permissions) return await refused("repository-refused");
      await github.assertCurrent();
      const before = await asked.lost(true);
      if (before) return await refused(before);
      const started = Date.now();
      const scoped = await this.application("POST", { access_token: github.accessToken, target, repositories: [name], permissions });
      if (scoped.status === 401) {
        await scoped.body?.cancel();
        throw unavailable();
      }
      if (scoped.status === 422 && asked.unfit) return await refused(await asked.unfit(scoped));
      const answer = await this.answer(scoped);
      if (answer === null) return await refused("repository-refused");
      const { token, expires_at } = credential.parse(answer);
      if (token === github.accessToken) throw unavailable();
      // Leave time for retries before the ten-minute limit. Never send a token until its cleanup survives a restart.
      const deadline = started + REMOTE_GITHUB_TOKEN_MS - 90_000;
      const naturalExpiry = expires_at ? Date.parse(expires_at) : NaN;
      const expiresAt = Number.isFinite(naturalExpiry) ? naturalExpiry : Date.now() + 8 * 60 * 60_000;
      try {
        await this.revocations.keep(claim, token, deadline, expiresAt, asked.standsOn && { ...asked.standsOn, ...(github.connectionId && { connectionId: github.connectionId }) });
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
        const lost = await asked.lost(false);
        if (lost) return await refused(lost);
        if (Date.now() >= Math.min(deadline, expiresAt)) throw unavailable();
        response = await readRepository(token);
      }
      if ((await inspect(response))?.id !== repo) return await refused("repository-refused");
      await github.assertCurrent();
      const after = await asked.lost(false);
      if (after) return await refused(after);
      return await give(token, () => {
        const left = Math.min(deadline, expiresAt) - Date.now();
        if (!(left > 0)) throw unavailable();
        return left;
      });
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

/** For signed-in people, so mounted after authentication. No computer takes part, so a pause of their connections changes nothing here. */
export function pullRequestRoute(access: RemoteGithubAccess) {
  const app = new Hono(), path = "/v1/remote-hosts/pull-request", act = path + "/act";
  const answer = <T>(schema: z.ZodType<T>, work: (userId: string, asked: T) => Promise<object>) => async (c: Context) => {
    c.header("Cache-Control", "no-store");
    try {
      const asked = schema.safeParse(await boundedJson(c.req.raw, 4096, AbortSignal.timeout(5_000)).catch(() => null));
      if (!asked.success) return c.json({ error: { code: "invalid_request", message: "Invalid request" } }, 400);
      return c.json(await work(c.get("user").id, asked.data));
    } catch (error) {
      // Never GitHub's own 401: here it would read as this person's sign-in to Zeros.
      if (error instanceof HttpError) return c.json({ error: { code: error.code, message: error.message } }, error.status === 401 ? 409 : error.status);
      return c.json({ error: { code: "unavailable", message: "Try again" } }, 503);
    }
  };
  app.post(path, rateLimit("remote-pull-request", 120, 60_000), answer(RemotePullRequestLookSchema, (userId, look) => access.pullRequest(userId, look)));
  app.post(act, rateLimit("remote-pull-request-act", 120, 60_000), answer(RemotePullRequestActionSchema, async (userId, asked) => ({ result: await actOnPullRequest(access, userId, asked) })));
  return staffOnly(access.pool, app, [], [`POST ${path}`, `POST ${act}`]);
}

/** For signed-in people, as Cloud's own lists are. */
export function githubSourcesRoute(access: Pick<RemoteGithubAccess, "pool" | "sources">) {
  const app = new Hono(), path = "/v1/remote-hosts/github-sources";
  app.use(path, rateLimit("remote-github-sources", 120, 60_000));
  app.post(path, async c => {
    c.header("Cache-Control", "no-store");
    const look = RemoteGithubSourcesLookSchema.safeParse(await boundedJson(c.req.raw, 4096, AbortSignal.timeout(5_000)).catch(() => null));
    if (!look.success) return c.json({ error: { code: "invalid_request", message: "Invalid request" } }, 400);
    try {
      const found = await access.sources(c.get("user").id, look.data);
      return c.json("branches" in found ? CloudGithubSourceBranchesSchema.parse(found) : "pullRequests" in found ? CloudGithubSourcePullRequestsSchema.parse(found)
        : "issues" in found ? GithubIssueListSchema.parse(found) : GithubIssueSchema.parse(found));
    } catch (error) { return sourceFailure(error); }
  });
  return staffOnly(access.pool, app, []);
}

/** Whether a signed-in person lets their own computers use GitHub. Switching it off stays open to whoever lost the role, and during a pause. */
export function githubSwitchRoute({ pool }: Pick<RemoteGithubAccess, "pool">) {
  const app = new Hono(), limit = rateLimit("remote-github-switch", 60, 60_000);
  const answer = async (c: Context, change?: string) => {
    c.header("Cache-Control", "no-store");
    const userId = c.get("user").id;
    try {
      return c.json(await withSystemTx(pool, async (tx): Promise<RemoteGithubSwitch> => {
        if (change) await tx.query(change, [userId]);
        return { enabled: !(await tx.query<{ off: boolean }>(`SELECT ${GITHUB_OFF("$1")} AS off`, [userId])).rows[0]!.off };
      }));
    } catch { return c.json({ error: { code: "unavailable", message: "Try again" } }, 503); }
  };
  app.get(switchRoute, limit, c => answer(c));
  app.put(switchRoute, limit, c => answer(c, "DELETE FROM remote_github_off WHERE user_id=$1"));
  app.delete(switchRoute, limit, c => answer(c, "INSERT INTO remote_github_off(user_id) VALUES ($1) ON CONFLICT DO NOTHING"));
  return staffOnly(pool, app, [`DELETE ${switchRoute}`]);
}

/** Signed by the computer, so mounted before authentication. */
export function githubRoute(access: Pick<RemoteGithubAccess, "access" | "use">) {
  const app = new Hono();
  const answers: [string, string, (signed: SignedText) => Promise<object>][] = [
    [route, "remote-github", signed => access.access(signed)], [useRoute, "remote-github-use", signed => access.use(signed)],
  ];
  for (const [path, limit, answer] of answers) {
    app.use(path, rateLimit(limit, 120, 60_000, c => {
      const ip = c.req.header("X-Real-IP")?.trim() ?? "";
      return isIP(ip) ? ip : "unknown";
    }));
    app.post(path, async c => {
      c.header("Cache-Control", "no-store");
      try {
        const signed = RemoteSignedTextSchema.safeParse(await boundedJson(c.req.raw, 64 * 1024, AbortSignal.timeout(5_000)).catch(() => null));
        if (!signed.success) return c.body(null,400);
        return c.json(await answer(signed.data));
      } catch (error) {
        if (error instanceof HttpError && error.code === "invalid_proof") return c.body(null,403);
        if (error instanceof HttpError && error.code === "operation_used") return c.body(null,409);
        if (error instanceof HttpError && error.code === remoteAccessPaused().code) return c.json({ error: { code: error.code, message: error.message } },503);
        return c.body(null,503);
      }
    });
  }
  return app;
}
