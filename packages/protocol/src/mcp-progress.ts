/** Cursor drops a tool call that is silent for 120 s, Claude one that is silent for 300 s. */
const PROGRESS_MS = 30_000;
export type McpProgressToken = string | number;
type Notify = (notification: { method: "notifications/progress"; params: { progressToken: McpProgressToken; progress: number } }) => Promise<void>;

/** Tells the agent that its call is still open, until the returned function is called. */
export function reportMcpProgress(token: McpProgressToken | undefined, notify: Notify): () => void {
  if (token === undefined) return () => {};
  let progress = 0;
  const timer = setInterval(() => { void notify({ method: "notifications/progress", params: { progressToken: token, progress: ++progress } }).catch(() => {}); }, PROGRESS_MS);
  return () => clearInterval(timer);
}
