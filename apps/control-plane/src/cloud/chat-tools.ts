import { HttpError } from "../authz.js";
import { withSystemTx } from "../db.js";
import type { McpStore } from "../mcp/store.js";
import { CloudGithubSourceIdentities } from "./github-source-identities.js";
import type { CloudV2Workspace } from "./store.js";
import { workspaceChatTools } from "./workspace-repository-mcp.js";

export const wantsChatTools = (header?: string) => header?.split(",").some(item => item.trim() === "chat-tools-v1");

export function readChatTools(store: McpStore, workspace: CloudV2Workspace, userId: string, chatId: string) {
  return withSystemTx(store.pool, async tx => {
    if (!chatId || chatId.length > 256 || chatId.includes("\0") || !(await tx.query(
      "SELECT 1 FROM cloud_v2_chats WHERE workspace_id=$1 AND chat_id=$2 AND deleted_at IS NULL", [workspace.id, chatId])).rowCount)
      throw new HttpError(404, "not_found", "Chat not found");
    const first = await new CloudGithubSourceIdentities(store.pool).primary(workspace, tx);
    return { tools: await workspaceChatTools(store, tx, workspace, userId, first) };
  }, { consistentRead: true });
}
