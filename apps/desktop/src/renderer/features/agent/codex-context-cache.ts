import type { ChatThread } from "../../state/store";
import { cloudWorkspaceKey, isCloudWorkspace, parseCloudScopedId } from "../../platform/bridge/cloud-workspace-key";
import { CODEX_CONTEXT_PRESENTATION_KEY, getAccountPresentationOwner, readAccountPresentation, writeAccountPresentation } from "../../platform/account-presentation-cache";
import { isLocalDevelopment } from "../../platform/runtime";
import type { AgentSessionState, AgentUsage } from "./use-agent-session";

const MAX_ENTRIES = 128;
const MAX_BYTES = 128 * 1024;
type ContextReading = Pick<AgentUsage, "used" | "size">;

export interface CodexContextKey {
  owner: string;
  chat: string;
}

export function codexContextKey(chat: ChatThread, slot: AgentSessionState): CodexContextKey | null {
  if (chat.kind === "terminal" || (slot.agentId ?? chat.agentId) !== "codex" ||
      (slot.cwd !== null && slot.cwd !== chat.folder)) return null;
  const binding = slot.agentId ? slot.providerBinding : chat.providerBinding;
  if (binding?.providerId !== "codex") return null;
  const cloud = parseCloudScopedId(chat.id);
  if (cloud ? cloudWorkspaceKey(cloud) !== chat.folder : isCloudWorkspace(chat.folder)) return null;
  const owner = getAccountPresentationOwner() ?? (!cloud && isLocalDevelopment() ? "device-local" : null);
  if (!owner) return null;
  // Cloud folders carry the organization and workspace IDs. Local chats are
  // located in the device's chat database by conversation ID and exact folder.
  return {
    owner,
    chat: JSON.stringify([cloud ? "cloud" : "local", chat.folder, chat.id,
      binding.providerId, binding.kind, binding.resumeId, binding.scopeId ?? null]),
  };
}

function readings(owner: string): Record<string, ContextReading> {
  const value = readAccountPresentation(CODEX_CONTEXT_PRESENTATION_KEY, owner, MAX_BYTES);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, ContextReading> : {};
}

function validReading(value: ContextReading | undefined): value is ContextReading {
  return !!value && Number.isSafeInteger(value.size) && value.size > 0 &&
    Number.isSafeInteger(value.used) && value.used >= 0;
}

export function restoreCodexContext(key: CodexContextKey): ContextReading | null {
  const value = readings(key.owner)[key.chat];
  return validReading(value) ? { used: value.used, size: value.size } : null;
}

export function persistCodexContext(key: CodexContextKey, value: ContextReading): void {
  if (!validReading(value)) return;
  const saved = readings(key.owner);
  const previous = saved[key.chat];
  if (previous?.size === value.size && previous.used === value.used) return;
  delete saved[key.chat];
  saved[key.chat] = { size: value.size, used: value.used };
  writeAccountPresentation(CODEX_CONTEXT_PRESENTATION_KEY, key.owner, Object.fromEntries(Object.entries(saved).slice(-MAX_ENTRIES)), MAX_BYTES);
}
