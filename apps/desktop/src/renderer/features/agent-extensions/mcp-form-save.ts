import { MCP_MAC_ONLY_CLOUD_ERROR, mcpMacOnlyCommand } from "../../../../shared/mcp-mac-only-command";
import { asString, draftError, newSecretsFromDraft, readRawServers, serverFromDraft, transportOf, type Draft, type RawServer } from "./mcp-server-model";

export interface McpSecretChanges {
  env?: Record<string, string | null>;
  headers?: Record<string, string | null>;
  oauthClientSecret?: string | null;
}

/** Where a draft is saved: `cloud` for Myself or an organization, whose
 * servers also run in cloud chats; `previous` is the definition it edits. */
export interface McpDraftPlace {
  cloud?: boolean;
  previous?: RawServer | null;
}

/** A command or working folder on this Mac can't start in cloud chats, so
 * Myself and organizations refuse it (D19, D77), as a move does. A server
 * saved so before this rule keeps its command and folder through an edit. */
export function mcpCloudCommandError(draft: Draft, place: McpDraftPlace): string | null {
  if (!place.cloud || draft.transport !== "stdio") return null;
  const macOnly = mcpMacOnlyCommand({ transport: "stdio", command: draft.command, cwd: draft.cwd });
  if (!macOnly) return null;
  const previous = place.previous;
  const kept = !!previous && transportOf(previous) === "stdio" && asString(previous.command).trim() === draft.command.trim()
    && asString(previous.cwd).trim() === draft.cwd.trim();
  return kept ? null : MCP_MAC_ONLY_CLOUD_ERROR[macOnly];
}

export function mcpDraftError(draft: Draft, takenNames = new Set<string>(), place: McpDraftPlace = {}): string | null {
  const error = draftError(draft, takenNames);
  if (error) return error;
  const cloudError = mcpCloudCommandError(draft, place);
  if (cloudError) return cloudError;
  if (draft.transport !== "stdio" && draft.auth === "header") {
    if (!draft.headers.some(row => row.key.trim())) return "Add at least one API key header.";
    const empty = draft.headers.find(row => row.key.trim() && !row.stored && !row.value.trim());
    if (empty) return `Enter a value for the ${empty.key.trim()} header.`;
  }
  return null;
}

export function secretChangesFromDraft(draft: Draft): McpSecretChanges {
  return {
    env: Object.fromEntries(newSecretsFromDraft(draft).map(row => [row.name, row.value])),
    ...(draft.transport !== "stdio" && draft.headers.length ? { headers: Object.fromEntries(draft.headers
      .filter(row => row.key.trim() && (!row.stored || row.value.length > 0))
      .map(row => [row.key.trim(), row.value])) } : {}),
    ...(draft.auth === "oauth" && draft.transport !== "stdio"
      ? (draft.oauthMode && draft.oauthMode !== "custom") || draft.clearOAuthClientSecret ? { oauthClientSecret: null }
        : draft.oauthClientSecret ? { oauthClientSecret: draft.oauthClientSecret } : {}
      : {}),
  };
}

/** One save path for both placements. Validation happens on submit, before any
 * credential write or configuration mutation. Backends own atomic persistence. */
export async function saveMcpDraft(input: {
  draft: Draft;
  initial: RawServer | null;
  takenNames: Set<string>;
  /** Saved to Myself or an organization (cloud chats get it). */
  cloud?: boolean;
  persist: (server: RawServer, secrets: McpSecretChanges) => Promise<void>;
}): Promise<void> {
  const error = mcpDraftError(input.draft, input.takenNames, { cloud: input.cloud, previous: input.initial });
  if (error) throw new Error(error);
  await input.persist(serverFromDraft(input.draft, input.initial), secretChangesFromDraft(input.draft));
}

/** The entry a local save left, and the credential id to edit it by from now on. The engine reports `savedId`
 * when the server kept another id than the one sent (an older entry keeps its id); without it, the sent id. */
export function savedLocalServer(result: { doc?: Record<string, unknown>; savedId?: unknown }, sentId: string, server: RawServer): { id: string; saved: RawServer } {
  const id = typeof result.savedId === "string" && result.savedId ? result.savedId : sentId;
  return { id, saved: readRawServers(result.doc).find(row => row.credential_id === id) ?? { ...server, credential_id: id } };
}
