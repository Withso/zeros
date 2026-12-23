import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { REMOTE_AGENT_SIGN_IN_OUTCOME_TEXT, type RemoteAgentProvider, type RemoteAgentSignInOutcome } from "@zeros/protocol/remote-agents";
import type { HostAgentRow } from "@zeros/protocol/remote-host-agents";
import { NOT_CONNECTED, refusalText } from "../remote-hosts/remote-chat-words";

const SIGN_IN_THERE = "Sign in on that computer.";
const INSTALL_THERE = "Install it on that computer where only its owner can change it.";
const BUSY = "Another device is signing in. Try again when it’s done.";

/** What a row offers. `off`: why its sign-in can't be pressed now. */
export interface MachineAgentView { line: string; offers: "menu" | "allow" | "sign-in" | "cancel" | "retry" | null; off?: string }

/** `own`: only on their own computer can someone sign an agent in from here. */
export function machineAgentView({ allowed, installed, runtime, signingIn, unavailable, ways }: HostAgentRow, own: boolean): MachineAgentView {
  const version = runtime?.version ?? installed?.version, off = own && ways.length ? undefined : SIGN_IN_THERE;
  const is = (...reasons: HostAgentRow["unavailable"]) => reasons.some(reason => unavailable.includes(reason));
  const signed = (words: string) => version ? `${words} · ${version}` : words;
  if (signingIn) return signingIn.by === "another-device" ? { line: "Signing in from another device", offers: "sign-in", off: BUSY } : { line: "Signing in…", offers: "cancel" };
  if (!allowed) return { line: "Not allowed here", offers: "allow" };
  if (is("not-installed")) return { line: "Not installed", offers: null };
  if (is("untrusted-location", "changed")) return { line: "Other people can change this program", offers: "sign-in", off: INSTALL_THERE };
  if (is("unsupported-platform")) return { line: "Not available on this computer", offers: null };
  if (is("unsupported-version")) return { line: version ? `Version ${version} is too old` : "This version is too old", offers: null };
  if (is("signed-out")) return { line: signed("Not signed in"), offers: "sign-in", off };
  if (unavailable.length) return { line: "Couldn’t check this agent", offers: "retry" };
  return { line: signed("Signed in"), offers: "menu", off };
}

/** How a sign-in ended, in the computer's own name. */
export const signInOutcomeText = (outcome: RemoteAgentSignInOutcome, provider: RemoteAgentProvider, computer: string) => outcome === "signed-in"
  ? `Signed in to ${AGENT_PROVIDERS[provider].name} on ${computer}.`
  : REMOTE_AGENT_SIGN_IN_OUTCOME_TEXT[outcome].replace(/\b[Tt]h(?:e|is) host\b/g, () => computer);

const REFUSED: Record<string, string> = {
  "sign-in-busy": BUSY, "sign-in-unsupported": SIGN_IN_THERE, uncertain: refusalText(undefined),
  "capability-not-granted": "Your account no longer has access to this computer. Ask its administrator.",
};
export function agentsRefusalText(error: unknown): string {
  const { code, reason } = (error ?? {}) as { code?: string; reason?: string };
  if (code === "REMOTE_UNAVAILABLE" || reason === "not-connected") return NOT_CONNECTED;
  return REFUSED[reason ?? ""] ?? refusalText(reason);
}
