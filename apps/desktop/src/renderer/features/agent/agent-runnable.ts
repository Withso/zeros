// ──────────────────────────────────────────────────────────
// Shared "is this agent ready to spawn?" predicate
// ──────────────────────────────────────────────────────────
//
// Single source of truth for the runnable check. Used by every
// surface that decides whether to offer an agent as a spawn target:
// EmptyComposer's auto-pick, the Conversation pane "+" menu's submenu, and
// spawn-default-chat's resolve.
//
// Readiness follows the engine's effective credential verdict for the selected
// connection method. An installed runtime alone cannot establish authentication.
// An unavailable probe still permits admission to report the actual runtime
// problem. Auth-free adapters only require installation.

import { isAgentProviderId } from "@zeros/protocol/agent-providers";
import type { BridgeRegistryAgent } from "../../platform/bridge/messages";

export function isRunnableAgent(a: BridgeRegistryAgent): boolean {
  if (a.cloud) return false;
  if (a.credentialOptional && a.installed) return true;
  if (a.authenticated === true) return true;
  // A company cloud can retry after its sign-in was refreshed outside Zeros.
  if (a.id === "claude" && (a.bedrockRegion || a.vertexRegion)) return true;
  // An unavailable auth probe is infrastructure uncertainty, not a negative
  // credential verdict. Keep an installed provider sendable so the real
  // admission failure (for example an unavailable execution prerequisite)
  // reaches the composer instead of replacing it with the false and
  // unactionable "Sign in required" flow. This must precede Cursor's
  // API-key-only branch: its key probe can be unavailable for the same reason.
  if (a.installed === true && a.authenticationUnavailableReason) return true;
  // Cursor's runtime is always bundled. Installation alone cannot establish
  // readiness: both its browser login and pasted-key modes need a credential.
  if (a.id === "cursor") return false;
  if (!a.authBinary && a.installed === true) return true;
  return false;
}

/** Composer/default choices require confirmed credentials for product agents.
 * An unavailable runtime probe may still be admitted for an existing chat, but
 * cannot make an unconfirmed provider selectable in a new chat. */
export function isSelectableAgent(agent: BridgeRegistryAgent): boolean {
  if (agent.credentialOptional) return !agent.cloud && !agent.authenticationUnavailableReason && agent.installed === true;
  return isAgentProviderId(agent.id)
    ? agent.authenticated === true
    : isRunnableAgent(agent);
}

// Older chats can carry provider IDs that differ from the current manifest.
const CURRENT_AGENT_PATTERNS: RegExp[] = [
  /claude|anthropic/i,
  /codex|openai|\bgpt\b/i,
  /cursor/i,
];

/** True when a chat references an agent the registry no longer offers, as
 *  distinct from merely not-installed (the registry still lists those with
 *  `installed: false`, and the spawn path surfaces a sign-in/install error).
 *
 *  Resolution order, designed so a current agent can NEVER false-positive:
 *    1. id matches a current family   → NOT removed (even if the snapshot is
 *       briefly missing it, or the chat stored a legacy/variant id).
 *    2. registry loaded + id unknown  → removed.
 *    3. registry still loading        → not removed (no cold-start flash).
 */
export function isRemovedAgent(
  agentId: string | null | undefined,
  agents: BridgeRegistryAgent[] | null,
): boolean {
  if (!agentId) return false;
  if (isAgentProviderId(agentId.toLowerCase())) return false;
  if (CURRENT_AGENT_PATTERNS.some((re) => re.test(agentId))) return false;
  if (agents == null) return false;
  return !agents.some((a) => a.id === agentId);
}
