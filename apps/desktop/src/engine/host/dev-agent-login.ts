import { z } from "zod";
import { RemotePrincipalSchema } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import type { HostAgentEvent } from "./adapter";
import { TRANSCRIPT_ENTRY_MAX_BYTES } from "./operation-params";
import { HostTextTurns, type GenerateText } from "./text-turns";

const scopeSchema = RemotePrincipalSchema.extend({ repositoryId: z.string().min(1).max(256) });
type Scope = z.infer<typeof scopeSchema>;
type Provider = "claude" | "codex" | "cursor";
type Login =
  | { source: "host"; scope: Scope; provider: Provider | "opencode"; generate: GenerateText }
  | {
      source: "cloud"; scope: Scope; provider: Provider; model: string; signer: RemoteDeviceSigner;
      grantId: string; expiresAt: number;
      execute(request: unknown, signal: AbortSignal): Promise<unknown>;
    };
const success = z.strictObject({ ok: z.literal(true), text: z.string().min(1).max(TRANSCRIPT_ENTRY_MAX_BYTES) });

/** Chosen by the host at composition, never by the remote operation. No fallback across accounts. */
export function devAgentLogin(login: Login, emit: (event: HostAgentEvent) => void, now = Date.now) {
  const scope = scopeSchema.parse(login.scope);
  const matches = (actual?: Scope) => !!actual && scopeSchema.keyof().options.every(k => scope[k] === actual[k]);
  if (login.source === "host") {
    const { generate } = login;
    return new HostTextTurns(login.provider, ({ prompt, signal }) => generate({ prompt, signal }), emit, matches);
  }
  const { grantId, expiresAt, provider, model, signer, execute } = login;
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
