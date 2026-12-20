import { openZerosDb } from "../db/database";
import { channel } from "../runtime";

/** This computer MCP servers live in zeros.db in the dev and Alpha channels (with the Customize redesign);
 *  a local settings row with value "0" keeps them in TOML there. Production keeps TOML. */
export const MCP_LOCAL_STORE_FLAG = "mcp_local_store";
/** Set in the same transaction as the imported rows; TOML layers are never read for MCP again while the store is on. */
export const MCP_TOML_IMPORT_FLAG = "mcp_toml_import_complete";

export function readLocalFlag(key: string): string | null {
  const row = openZerosDb().prepare("SELECT value FROM settings WHERE key = ? AND scope = 'local'").get(key) as
    | { value: string }
    | undefined;
  return row?.value ?? null;
}

const MCP_LOCAL_STORE_CHANNELS: readonly string[] = ["dev", "alpha"];

/** The channel is checked first so other channels never open zeros.db from the MCP resolver. */
export function mcpLocalStoreEnabled(): boolean {
  try {
    return MCP_LOCAL_STORE_CHANNELS.includes(channel()) && readLocalFlag(MCP_LOCAL_STORE_FLAG) !== "0";
  } catch {
    return false;
  }
}

/** The registry reads zeros.db only once the import has committed; until then TOML stays the source. */
export function mcpLocalStoreActive(): boolean {
  if (!mcpLocalStoreEnabled()) return false;
  try {
    return readLocalFlag(MCP_TOML_IMPORT_FLAG) !== null;
  } catch {
    return false;
  }
}
