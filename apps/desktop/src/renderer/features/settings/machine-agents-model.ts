import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { REMOTE_AGENT_SIGN_IN_OUTCOME_TEXT, type RemoteAgentProvider, type RemoteAgentSignInOutcome } from "@zeros/protocol/remote-agents";
import type { HostAgentInstallOutcome, HostAgentRow } from "@zeros/protocol/remote-host-agents";
import { NOT_CONNECTED, refusalText } from "../remote-hosts/remote-chat-words";

const SIGN_IN_THERE = "Sign in on that computer.";
const INSTALL_THERE = "Install it on that computer where only its owner can change it.";
const BUSY = "Another device is signing in. Try again when it’s done.";

/** What a row offers. `off`: why its sign-in can't be pressed now. `newer`: the version its menu can update to. */
export interface MachineAgentView {
  line: string; offers: "menu" | "allow" | "sign-in" | "cancel" | "retry" | "install" | "update" | "cancel-install" | null; off?: string; newer?: string;
}

/** `own`: only on their own computer can someone sign an agent in from here. */
export function machineAgentView({ allowed, installed, runtime, signingIn, unavailable, ways, installable, installing, newer }: HostAgentRow, own: boolean): MachineAgentView {
  const version = runtime?.version ?? installed?.version, off = own && ways.length ? undefined : SIGN_IN_THERE;
  const is = (...reasons: HostAgentRow["unavailable"]) => reasons.some(reason => unavailable.includes(reason));
  /** Zeros installed it. */
  const zeros = runtime?.source === "managed";
  const signed = (words: string) => version ? `${words} · ${version}` : words;
  if (signingIn) return signingIn.by === "another-device" ? { line: "Signing in from another device", offers: "sign-in", off: BUSY } : { line: "Signing in…", offers: "cancel" };
  if (!allowed) return { line: "Not allowed here", offers: "allow" };
  if (installing) return { line: `${zeros && version ? "Updating" : "Installing"}…${installing.percent === null ? "" : ` ${installing.percent}%`}`, offers: "cancel-install" };
  if (is("not-installed")) return { line: "Not installed", offers: installable ? "install" : null };
  if (is("untrusted-location", "changed")) return { line: "Other people can change this program", ...(installable ? { offers: "install" } : { offers: "sign-in", off: INSTALL_THERE }) };
  if (is("unsupported-platform")) return { line: "Not available on this computer", offers: null };
  if (is("unsupported-version")) return { line: version ? `Version ${version} is too ${installable && version.localeCompare(installable, "en", { numeric: true }) > 0 ? "new" : "old"}` : "This version is too old",
    offers: installable ? zeros ? "update" : "install" : null };
  if (is("signed-out")) return { line: signed("Not signed in"), offers: "sign-in", off };
  if (unavailable.length) return { line: "Couldn’t check this agent", offers: "retry" };
  return { line: signed("Signed in"), offers: "menu", off, ...(newer && { newer }) };
}

/** How an installation ended, for the device that asked. `kept`: the version that stays in use. */
export function installOutcomeText(outcome: HostAgentInstallOutcome, provider: RemoteAgentProvider, computer: string, kept: string | null): string {
  const { name } = AGENT_PROVIDERS[provider];
  switch (outcome) {
    case "installed": return `Installed ${name} on ${computer}.`;
    case "updated": return `Updated ${name} on ${computer}.`;
    case "no-space": return `Not enough space on ${computer}.`;
    case "download-failed": return `Couldn’t download ${name}. Check ${computer}’s connection.`;
    case "not-started": if (kept) return `The new version didn’t start. ${computer} still uses ${kept}.`;
  }
  return `Couldn’t install ${name} on ${computer}.`;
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
