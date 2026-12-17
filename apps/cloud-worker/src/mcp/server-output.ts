/** U11: where the worker keeps its MCP servers' output, under its state directory. */
export const MCP_OUTPUT_DIRECTORY = "mcp-output";
/** Lines kept and read per server. */
export const MCP_OUTPUT_LINES = 200;

/** One person's runs of one server. A shared (acting-user) workspace keeps each person's apart; any other workspace
 * has one person, its creator, whose runs carry no user. */
export const mcpOutputKey = (userId: string | null, serverId: string): string => userId ? `${userId}/${serverId}` : serverId;
