import { z } from "zod";
import { RemotePrincipalSchema } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import type { HostAgentEvent } from "./adapter";
import { TRANSCRIPT_ENTRY_MAX_BYTES } from "./operation-params";
import { HOST_TEXT_PROVIDERS, HostTextTurns, type GenerateText } from "./text-turns";

const scopeSchema = RemotePrincipalSchema.extend({ repositoryId: z.string().min(1).max(256) });
type Scope = z.infer<typeof scopeSchema>;
const textProvider = z.enum(HOST_TEXT_PROVIDERS);
/** Claude Code, Codex and OpenCode run on a host only as real sessions, with the host account's own login. */
const hostProvider = textProvider.extract(["cursor", "antigravity"]);
const cloudProvider = textProvider.extract(["claude", "codex", "cursor"]);
type Login =
  | { source: "host"; scope: Scope; provider: z.infer<typeof hostProvider>; generate: GenerateText; agentCommands?: boolean }
  | {
      source: "cloud"; scope: Scope; provider: z.infer<typeof cloudProvider>; model: string; signer: RemoteDeviceSigner;
      grantId: string; expiresAt: number;
      execute(request: unknown, signal: AbortSignal): Promise<unknown>;
    };
const success = z.strictObject({ ok: z.literal(true), text: z.string().min(1).max(TRANSCRIPT_ENTRY_MAX_BYTES) });

/** Chosen by the host at composition, never by the remote operation. No fallback across accounts. */
export function devAgentLogin(login: Login, emit: (event: HostAgentEvent) => void, now = Date.now) {
  const scope = scopeSchema.parse(login.scope);
  const matches = (actual?: Scope) => !!actual && scopeSchema.keyof().options.every(k => scope[k] === actual[k]);
  if (login.source === "host") {
    const { generate, agentCommands } = login;
    return new HostTextTurns(hostProvider.parse(login.provider), ({ prompt, signal, runCommand }) =>
      generate({ prompt, signal, ...(agentCommands === true && runCommand ? { runCommand } : {}) }), emit, matches);
  }
  if (login.source !== "cloud") throw new Error("Unknown remote login source");
  const { grantId, expiresAt, model, signer, execute } = login;
  const provider = cloudProvider.parse(login.provider);
  return new HostTextTurns(provider, async function* ({ prompt, signal, turnId }) {
    signal.throwIfAborted();
    const bytes = JSON.stringify(["zeros.remote.agent-text.v1", grantId, scope.hostId, scope.profileId,
      scope.controllerId, scope.grantEpoch, scope.repositoryId, provider, model, turnId, prompt]);
    const signature = signer.sign(Buffer.from(bytes));
    const reply = await execute({ ...scope, grantId, provider, model, turnId, prompt, signature }, signal);
    signal.throwIfAborted();
    yield success.parse(reply).text;
  }, emit, actual => matches(actual) && now() < expiresAt);
}

/** Only the host composition supplies the trusted origin. No redirects, login cookies or automatic retries. */
export function remoteAgentClient(origin: string, send: (request: Request) => Promise<Response> = fetch) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin) throw new Error("Expected a trusted HTTPS origin");
  return async (turn: unknown, signal: AbortSignal) => {
    try {
      signal.throwIfAborted();
      const response = await send(new Request(origin + "/v1/remote-agent/turn", {
        method: "POST", body: JSON.stringify(turn), headers: { "content-type": "application/json" },
        signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]), credentials: "omit", redirect: "error",
        cache: "no-store",
      }));
      const reader = response.body?.getReader();
      if (!reader) return { ok: false };
      try {
        if (response.status !== 200 || response.redirected || signal.aborted) return { ok: false };
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.length;
          if (bytes > 6 * TRANSCRIPT_ENTRY_MAX_BYTES + 1024) return { ok: false };
          chunks.push(chunk.value);
        }
        const reply = success.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        if (signal.aborted || Buffer.byteLength(reply.text) > TRANSCRIPT_ENTRY_MAX_BYTES) return { ok: false };
        return reply;
      } finally {
        void reader.cancel().catch(() => {});
      }
    } catch {
      return { ok: false };
    }
  };
}
