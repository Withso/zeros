// A This computer sign-in server's accounts (Cust-MCP-Accounts), from the
// local MCP store: `mcp.accounts` reads them, `mcp.account` changes one and
// answers the list again. Repositories are this computer's, by id.

import { workspaceOp } from "../../../platform/bridge/workspace-bridge";
import { runtimeExecutionKey, type RuntimeClient } from "../../../platform/bridge/ws-client";
import { KeyedAsyncCache } from "../../../shared/lib/keyed-async-cache";
import { useCachedRead } from "../../../state/use-cached-read";
import { asString, type RawServer } from "../mcp-server-model";
import type { McpAccountInput, McpAccountRepositoryInput } from "./mcp-accounts-model";

export interface LocalMcpAccounts {
  accounts: McpAccountInput[];
  accountRepositories: McpAccountRepositoryInput[];
  repositories: { value: string; label: string }[];
}

export type LocalMcpAccountChange =
  | { action: "add"; label?: string }
  | { action: "rename"; accountId: string; label: string | null }
  | { action: "makeDefault" | "remove" | "signOut"; accountId: string }
  | { action: "repository"; accountId: string; repoId: string; use: boolean };

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** The engine's answer, keeping only well-formed entries. */
export function parseLocalMcpAccounts(value: unknown): LocalMcpAccounts {
  const body = isRecord(value) ? value : {};
  const list = (key: string) => Array.isArray(body[key]) ? (body[key] as unknown[]).filter(isRecord) : [];
  const text = (entry: Record<string, unknown>, key: string) => typeof entry[key] === "string" ? entry[key] as string : null;
  return {
    accounts: list("accounts").flatMap((entry) => {
      const id = text(entry, "id");
      return id ? [{ id, label: text(entry, "label"), identity: text(entry, "identity"), isDefault: entry.isDefault === true,
        status: entry.status === "connected" ? "connected" as const : "needs-auth" as const }] : [];
    }),
    accountRepositories: list("accountRepositories").flatMap((entry) => {
      const repository = text(entry, "repository"), accountId = text(entry, "accountId");
      return repository && accountId ? [{ repository, accountId }] : [];
    }),
    repositories: list("repositories").flatMap((entry) => {
      const repoId = text(entry, "value"), label = text(entry, "label");
      return repoId && label ? [{ value: repoId, label }] : [];
    }),
  };
}

/** The store id of a This computer sign-in server, when it keeps accounts there. */
export function localAccountServerId(server: RawServer, inLocalStore: boolean): string | null {
  if (!inLocalStore || server.auth !== "oauth" || server.transport === "stdio") return null;
  return asString(server.credential_id) || null;
}

export const localMcpAccountsCache = new KeyedAsyncCache<LocalMcpAccounts>(8);
const cacheKey = (execution: string, id: string) => JSON.stringify([execution, id]);

export async function readLocalMcpAccounts(bridge: RuntimeClient, id: string): Promise<LocalMcpAccounts> {
  return parseLocalMcpAccounts(await workspaceOp(bridge, "mcp.accounts", { id }));
}

/** Changes one account and caches the list the engine answers. Answers the new account's id after `add`. */
export async function changeLocalMcpAccount(bridge: RuntimeClient, execution: string, id: string, change: LocalMcpAccountChange): Promise<string | undefined> {
  if (runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("The connection changed. Reopen this server and try again.");
  const result = await workspaceOp(bridge, "mcp.account", { id, ...change });
  localMcpAccountsCache.setData(cacheKey(execution, id), parseLocalMcpAccounts(result));
  return isRecord(result) && typeof result.accountId === "string" ? result.accountId : undefined;
}

/** The accounts last read for a server, if any. */
export function localMcpAccountsSnapshot(execution: string, id: string): LocalMcpAccounts | undefined {
  return localMcpAccountsCache.getSnapshot(cacheKey(execution, id)).data;
}

export function refreshLocalMcpAccounts(execution: string, id: string): void {
  localMcpAccountsCache.invalidate(cacheKey(execution, id));
}

/** The open drawer's accounts, read while `id` is set. */
export function useLocalMcpAccounts(bridge: RuntimeClient | null, execution: string, id: string | null) {
  const key = bridge && id ? cacheKey(execution, id) : null;
  return useCachedRead(localMcpAccountsCache, key, async () => {
    if (!bridge || !id || runtimeExecutionKey(bridge.executionIdentity) !== execution) throw new Error("MCP connection changed.");
    return readLocalMcpAccounts(bridge, id);
  });
}
