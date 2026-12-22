import { createHash } from "node:crypto";
import type { RemoteAuthorityRefusal } from "@zeros/protocol/remote-authority";
import type { RemoteSignedText } from "@zeros/protocol/remote-directory";
import {
  remoteGithubIntent, RemoteGithubReplySchema, remoteGithubSigned, type RemoteGithubRequest,
} from "@zeros/protocol/remote-github";
import { canonicalRemoteJson } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { CheckoutUncertain, type CheckoutWrite } from "../../../shared/remote-checkout-contract";
import { nodeRemoteCrypto } from "./device-keys";
import type { PublishBinding } from "./publish-branch";

type Transfer = Extract<CheckoutWrite, { operation: "git.push" | "git.fetch" }>;
type Github = Extract<PublishBinding["target"], { kind: "github" }>;
type Ask = (request: RemoteSignedText) => Promise<Buffer>;
const MAX_REPLY = 4096;

export function askGithubAt(origin: string, fetcher = fetch): Ask {
  const url = new URL(origin + "/v1/remote-hosts/github-access");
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
function decode(bytes: Buffer) {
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
    const parsed = RemoteGithubReplySchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (!parsed.success) return;
    if (parsed.data.state === "refused") return parsed.data;
    if (!token || !token.every(c => c >= 48 && c <= 57 || c >= 65 && c <= 90 || c >= 97 && c <= 122 || c === 45 || c === 46 || c === 95)) return;
    const result = { state: "token" as const, token, expiresInMs: parsed.data.expiresInMs };
    token = undefined;
    return result;
  } finally { token?.fill(0); }
}

export class HostGithubAccess {
  constructor(private readonly deps: {
    signer: RemoteDeviceSigner;
    deviceKey(controllerId: string): string | undefined;
    project(repositoryId: string): string | null;
    ask: Ask;
  }) {}

  async transfer<T>(scope: PublishBinding["scope"], operationId: string, change: Transfer, allowed: () => boolean,
    run: (target: Github, current: () => boolean) => Promise<T>): Promise<{ refusal: RemoteAuthorityRefusal | "capability-not-granted" } | { result: T }> {
    const { hostId, profileId, controllerId, repositoryId } = scope;
    const use = change.operation === "git.push" ? "push" : "fetch";
    const refusal = use === "push" ? "publish-refused" : "fetch-refused";
    const { intent, project } = change.params;
    const { signer } = this.deps;
    const deviceKey = this.deps.deviceKey(controllerId);
    if (!intent || !project || !deviceKey || !remoteGithubIntent(intent, { deviceKey, hostId, profileId, operationId, use, project }) ||
        !nodeRemoteCrypto.verify(deviceKey, remoteGithubSigned("intent", intent.payload), intent.signature)) return { refusal };
    const approved = this.deps.project(repositoryId);
    if (!approved) return { refusal: "github-not-set" };
    if (approved !== project || !allowed()) return { refusal };
    const payload = canonicalRemoteJson({ format: 1, hostId, profileId, intent } satisfies RemoteGithubRequest);
    const started = Date.now();
    let token: Buffer | undefined;
    try {
      const bytes = await this.deps.ask({ payload, keyId: createHash("sha256").update(signer.publicKey).digest("base64url").slice(0, 16),
        signature: signer.sign(remoteGithubSigned("request", payload)) });
      let reply;
      try { reply = decode(bytes); } finally { bytes.fill(0); }
      if (!reply) return { refusal: "github-unavailable" };
      if (reply.state === "refused") return { refusal: reply.reason === "repository-refused" ? refusal :
        reply.reason === "not-allowed" ? "capability-not-granted" : reply.reason };
      token = reply.token;
      const deadline = started + reply.expiresInMs;
      const current = () => Date.now() < deadline && this.deps.deviceKey(controllerId) === deviceKey && this.deps.project(repositoryId) === approved && allowed();
      if (!current()) return { refusal: "access-changed" };
      const [owner, name] = project.split("/");
      return { result: await run({ kind: "github", owner: owner!, name: name!, token }, current) };
    } catch (error) {
      if (error instanceof CheckoutUncertain) throw error;
      return { refusal: "github-unavailable" };
    } finally { token?.fill(0); }
  }
}
