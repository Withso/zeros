/** What cloud workspaces run, from the cloud worker's exact pins in
 * apps/cloud-worker/package.json. Claude is the Claude Code CLI its Agent SDK
 * ships; Cursor is the SDK itself. A test keeps these equal to the pins. */
export const CLOUD_AGENT_RUNTIME_VERSIONS: Readonly<Record<string, string>> = {
  claude: "2.1.353",
  codex: "0.180.0",
  cursor: "1.6.1",
};
