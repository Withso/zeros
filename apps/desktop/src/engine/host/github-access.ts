import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { RemoteAuthorityRefusal } from "@zeros/protocol/remote-authority";
import type { RemoteSignedText } from "@zeros/protocol/remote-directory";
import {
  remoteGithubIntent, RemoteGithubReplySchema, remoteGithubSigned, remotePullRequestText,
  type RemoteGithubReply, type RemoteGithubRequest, type RemoteGithubUseReply, type RemotePullRequest, type RemoteSignedIntent,
} from "@zeros/protocol/remote-github";
import type { z } from "zod";
import { canonicalRemoteJson } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { CheckoutUncertain, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { nodeRemoteCrypto } from "./device-keys";
import { openPullRequest, type OpenedPullRequest } from "./github-pull-request";
import type { HostGithubStanding } from "./github-standing";
import { TransferStopped, type PublishBinding, type TransferStop } from "./publish-branch";

type Transfer = Extract<CheckoutWrite, { operation: "git.push" | "git.fetch" }>;
type Github = Extract<PublishBinding["target"], { kind: "github" }>;
export type AskGithub = (request: RemoteSignedText) => Promise<Buffer>;
type Standing = Pick<HostGithubStanding, "access" | "projects">;
/** One fetch that a person's device signed. */
export type SignedFetch = { scope: IntentScope; operationId: string; project: string; intent: RemoteSignedIntent };
type IntentScope = Omit<PublishBinding["scope"], "workspaceId" | "bindingGeneration">;
type Refusal = RemoteAuthorityRefusal | "capability-not-granted" | TransferStop;
const MAX_REPLY = 4096;
const REST_MS = 60 * 60_000;

export function askGithubAt(origin: string, fetcher = fetch, route: "github-access" | "github-use" = "github-access"): AskGithub {
  const url = new URL(origin + "/v1/remote-hosts/" + route);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
    throw new Error("GitHub access requires HTTPS");
  return async signed => {
    const response = await fetcher(url, { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json" }, body: JSON.stringify(signed) });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error("GitHub unavailable");
    }
    const bytes = Buffer.alloc(MAX_REPLY);
    let offset = 0;
    try {
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        try { bytes.set(chunk, offset); offset += chunk.length; } finally { chunk.fill(0); }
      }
      return bytes.subarray(0, offset);
    } catch {
      bytes.fill(0);
      throw new Error("GitHub unavailable");
    }
  };
}

// The route emits compact JSON. Mask the token before decoding any metadata, so
// the raw credential never becomes an immutable JavaScript string on the host.
export function decodeGithubReply<Reply extends RemoteGithubReply | RemoteGithubUseReply>(bytes: Buffer, schema: z.ZodType<Reply>) {
  const field = '"token":"';
  const key = bytes.indexOf(field);
  const start = key + field.length;
  const end = bytes.indexOf(34, start);
  let token: Buffer | undefined;
  if (key >= 0) {
    if (end < start + 10 || end > start + 2048 || bytes.indexOf(field, start) >= 0) return;
    token = Buffer.from(bytes.subarray(start, end));
    bytes.fill(120, start, end);
  }
  try {
    const parsed = schema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!parsed.success) return;
    if (parsed.data.state !== "token") return parsed.data as Exclude<Reply, { state: "token" }>;
    if (!token || !token.every(c => c >= 48 && c <= 57 || c >= 65 && c <= 90 || c >= 97 && c <= 122 || c === 45 || c === 46 || c === 95)) return;
    const result = { state: "token" as const, token, expiresInMs: parsed.data.expiresInMs };
    token = undefined;
    return result;
  } finally { token?.fill(0); }
}

export const pullRequestDigest = (pull: RemotePullRequest) => createHash("sha256").update(remotePullRequestText(pull)).digest("base64url");

/** Null once `until` has passed. */
const within = <T>(work: Promise<T>, until?: number) => until === undefined ? work : Promise.race([work, delay(until - Date.now(), null, { ref: false })]);

const OWN_FETCH = "fetch for a new workspace with this computer's own sign-in";
type Transferring = "push" | "fetch" | "fetch for a new workspace" | typeof OWN_FETCH;
export class HostGithubAccess {
  constructor(private readonly deps: {
    signer: RemoteDeviceSigner;
    deviceKey(controllerId: string): string | undefined;
    project(repositoryId: string): string | null;
    ask: AskGithub;
    fetcher?: typeof fetch;
    /** One line for each push, fetch or pull request that stops: where, why, and after how long. Never the access, a URL, a name or Git's text. */
    log?: (line: string) => void;
  }) {}

  private log(what: Transferring | "pull request", how: string) { (this.deps.log ?? (line => console.error(line)))(`${what === OWN_FETCH ? "Git" : "GitHub"} ${what} ${how}`); }

  private stopped(what: Transferring | "pull request", started: number, code: string, step?: string, detail?: string) {
    this.log(what, `stopped${step ? " at " + step : ""}: ${what === OWN_FETCH ? code.replace(/^github-/, "") : code}${detail ? " (" + detail + ")" : ""} after ${Math.floor((Date.now() - started) / 1000)} s`);
  }

  /** `branch`: the one of GitHub's that this workspace goes on with. Zeros refuses a push to it while it is the default one. */
  async transfer<T>(scope: PublishBinding["scope"], operationId: string, change: Transfer, allowed: () => boolean,
    run: (target: Github, current: () => boolean) => Promise<T>, branch?: string | null): Promise<{ refusal: Refusal } | { result: T }> {
    return this.guarded(change.operation === "git.push" ? "push" : "fetch", refused => this.exchange(scope, operationId, change, allowed, run, refused, branch));
  }

  /** A push that nobody signs, with the access that this repository has on its person's own computer. */
  pushStanding<T>(repositoryId: string, standing: Standing, allowed: () => boolean,
    run: (target: Github, current: () => boolean) => Promise<T>, branch?: string | null): Promise<{ refusal: Refusal } | { result: T }> {
    return this.guarded("push", refused => this.withStanding(repositoryId, standing, allowed, run, refused, undefined, branch));
  }

  /** Until when the new workspaces of a repository don't wait for a fetch. */
  private readonly resting = new Map<string, number>();

  /** The same for what a new workspace begins from. `own`: with the computer's own Git sign-in, for any server. Somebody waits for it, so it
   * ends at `until`. A large history or no connection would bring the next ones there too, so for a while they begin at once. What a
   * person `picked` neither rests nor lets the others rest. */
  async fetchForBase<T>(repositoryId: string, access: Standing | SignedFetch | "own" | null, allowed: () => boolean, until: number,
    run: (access: Github | "own", current: () => boolean) => Promise<T>, picked = false): Promise<{ refusal: Refusal } | { result: T }> {
    const use = access === "own" ? OWN_FETCH : "fetch for a new workspace";
    const left = (why: string) => { this.log(use, `left out: ${why}`); return { refusal: "github-unavailable" as const }; };
    if (!access) return left("no access");
    if (!picked && Date.now() < (this.resting.get(repositoryId) ?? 0)) return left("the last one ended at its limit");
    return this.guarded(use, async refused => {
      const ended = (detail?: string) => { if (detail === "timeout" && !picked) this.resting.set(repositoryId, Date.now() + REST_MS); };
      const stopped: typeof refused = (refusal, step, detail) => { ended(detail); return refused(refusal, step, detail); };
      try {
        if (access === "own") return { result: await run(access, allowed) };
        if (!("intent" in access)) return await this.withStanding(repositoryId, access, allowed, run, stopped, until);
        const { scope, operationId, project, intent } = access;
        return await this.exchange(scope, operationId, { operation: "git.fetch", params: { project, intent } }, allowed, run, stopped, null, until);
      } catch (error) {
        if (error instanceof TransferStopped) ended(error.detail);
        throw error;
      }
    });
  }

  /** The same for a pull request. */
  async openStanding(repositoryId: string, standing: Standing, pull: RemotePullRequest, allowed: () => boolean): Promise<OpenedPullRequest | null> {
    const started = Date.now();
    const reply = await this.withStanding(repositoryId, standing, allowed, ({ owner, name, token }) => openPullRequest(token.toString("ascii"), `${owner}/${name}`, pull, this.deps.fetcher), refusal => ({ refusal }));
    const answer = "result" in reply ? reply.result : null;
    if (answer?.state !== "pull-request") this.stopped("pull request", started, answer?.reason ?? "pull-request-unavailable", "open");
    return answer;
  }

  private async withStanding<T>(repositoryId: string, standing: Standing, allowed: () => boolean, run: (target: Github, current: () => boolean) => Promise<T>,
    refused: (refusal: Refusal, step?: string, detail?: string) => { refusal: Refusal }, until?: number, branch?: string | null): Promise<{ refusal: Refusal } | { result: T }> {
    const project = this.deps.project(repositoryId);
    if (!project) return refused("github-not-set");
    const given = await within(standing.access(project, undefined, branch), until);
    if (!given) return refused("github-unavailable", "access", "timeout");
    // Asked again, the tool shows its card, or says what is missing.
    if (given.state !== "token") return refused(given.state === "refused" && given.reason === "default-branch" ? given.reason : "github-unavailable");
    const token = Buffer.from(given.token, "ascii"), [owner, name] = project.split("/");
    const current = () => Date.now() < given.expiresAt && this.deps.project(repositoryId) === project && standing.projects().includes(project) && allowed();
    try {
      return current() ? { result: await run({ kind: "github", owner: owner!, name: name!, token }, current) } : refused("access-changed");
    } catch (error) {
      if (error instanceof TransferStopped && error.reason === "github-denied") void standing.access(project, createHash("sha256").update(token).digest("hex")).catch(() => undefined);
      throw error;
    } finally { token.fill(0); }
  }

  private async guarded<T>(use: Transferring, work: (refused: (refusal: Refusal, step?: string, detail?: string) => { refusal: Refusal }) => Promise<T>): Promise<T | { refusal: Refusal }> {
    const started = Date.now();
    const refused = (refusal: Refusal, step = "access", detail?: string) => { this.stopped(use, started, refusal, step, detail); return { refusal }; };
    try {
      return await work(refused);
    } catch (error) {
      if (error instanceof CheckoutUncertain) {
        // The push or the record of it began: whatever happened stays to be checked.
        const cause = (error as { cause?: unknown }).cause, why = cause instanceof TransferStopped ? cause : undefined;
        this.stopped(use, started, "outcome-unknown", why?.step ?? use, why?.detail);
        throw error;
      }
      if (error instanceof TransferStopped) return refused(error.reason, error.step, error.detail);
      return refused("host-operation-failed", "");
    }
  }

  private async exchange<T>(scope: IntentScope, operationId: string, change: Transfer, allowed: () => boolean,
    run: (target: Github, current: () => boolean) => Promise<T>, refused: (refusal: Refusal, step?: string, detail?: string) => { refusal: Refusal }, branch?: string | null, until?: number): Promise<{ refusal: Refusal } | { result: T }> {
    const { hostId, profileId, controllerId, repositoryId } = scope;
    const use = change.operation === "git.push" ? "push" : "fetch";
    const refusal = use === "push" ? "publish-refused" : "fetch-refused";
    const { intent, project } = change.params;
    const { signer } = this.deps;
    const deviceKey = this.deps.deviceKey(controllerId);
    if (!intent || !project || !deviceKey || !remoteGithubIntent(intent, { deviceKey, hostId, profileId, operationId, use, project }) ||
        !nodeRemoteCrypto.verify(deviceKey, remoteGithubSigned("intent", intent.payload), intent.signature)) return refused(refusal);
    const approved = this.deps.project(repositoryId);
    if (!approved) return refused("github-not-set");
    if (approved !== project || !allowed()) return refused(refusal);
    const payload = canonicalRemoteJson({ format: 1, hostId, profileId, intent, ...(branch && { branch }) } satisfies RemoteGithubRequest);
    const started = Date.now();
    let token: Buffer | undefined, reply;
    try {
      try {
        const asked = this.deps.ask({ payload, keyId: createHash("sha256").update(signer.publicKey).digest("base64url").slice(0, 16),
          signature: signer.sign(remoteGithubSigned("request", payload)) });
        const bytes = await within(asked, until);
        if (!bytes) {
          void asked.then(late => late.fill(0), () => undefined);
          return refused("github-unavailable", "access", "timeout");
        }
        try { reply = decodeGithubReply(bytes, RemoteGithubReplySchema); } finally { bytes.fill(0); }
      } catch { return refused("github-unavailable"); }
      if (!reply) return refused("github-unavailable");
      if (reply.state === "pull-request" || (reply.state === "refused" && reply.reason.startsWith("pull-request"))) return refused("github-unavailable");
      if (reply.state === "refused") return refused(reply.reason === "repository-refused" ? refusal :
        reply.reason === "not-allowed" ? "capability-not-granted" : reply.reason as RemoteAuthorityRefusal);
      token = reply.token;
      const deadline = started + reply.expiresInMs;
      const current = () => Date.now() < deadline && this.deps.deviceKey(controllerId) === deviceKey && this.deps.project(repositoryId) === approved && allowed();
      if (!current()) return refused("access-changed");
      const [owner, name] = project.split("/");
      return { result: await run({ kind: "github", owner: owner!, name: name!, token }, current) };
    } finally { token?.fill(0); }
  }

  /** Whether this device signed exactly this for this workspace's repository. Checked again by the control plane. */
  signed(scope: PublishBinding["scope"], intent: RemoteSignedIntent, use: "push" | "pull-request", pull: RemotePullRequest): string | null {
    const { hostId, profileId, controllerId, repositoryId } = scope, deviceKey = this.deps.deviceKey(controllerId), project = this.deps.project(repositoryId);
    let operationId: string;
    try { operationId = String((JSON.parse(intent.payload) as { operationId?: unknown }).operationId); } catch { return null; }
    return deviceKey && project && remoteGithubIntent(intent, { deviceKey, hostId, profileId, operationId, use, project, ...(use === "pull-request" && { pullRequest: pullRequestDigest(pull) }) }) &&
      nodeRemoteCrypto.verify(deviceKey, remoteGithubSigned("intent", intent.payload), intent.signature) ? operationId : null;
  }

  project(repositoryId: string): string | null { return this.deps.project(repositoryId); }

  /** The control plane opens it. This host only passes on what the device signed. */
  async openPullRequest(scope: PublishBinding["scope"], intent: RemoteSignedIntent, pull: RemotePullRequest, allowed: () => boolean): Promise<Exclude<RemoteGithubReply, { state: "token" }> | null> {
    const started = Date.now(), reply = await this.askToOpen(scope, intent, pull, allowed);
    if (reply?.state !== "pull-request") this.stopped("pull request", started, reply?.reason ?? "pull-request-unavailable", "open");
    return reply;
  }

  private async askToOpen(scope: PublishBinding["scope"], intent: RemoteSignedIntent, pull: RemotePullRequest, allowed: () => boolean): Promise<Exclude<RemoteGithubReply, { state: "token" }> | null> {
    if (!this.signed(scope, intent, "pull-request", pull) || !allowed()) return null;
    const { signer } = this.deps;
    const payload = canonicalRemoteJson({ format: 1, hostId: scope.hostId, profileId: scope.profileId, intent, pullRequest: pull } satisfies RemoteGithubRequest);
    try {
      const bytes = await this.deps.ask({ payload, keyId: createHash("sha256").update(signer.publicKey).digest("base64url").slice(0, 16),
        signature: signer.sign(remoteGithubSigned("request", payload)) });
      try {
        const reply = decodeGithubReply(bytes, RemoteGithubReplySchema);
        if (reply?.state === "token") reply.token.fill(0);
        return reply && reply.state !== "token" ? reply : null;
      } finally { bytes.fill(0); }
    } catch { return null; }
  }
}
