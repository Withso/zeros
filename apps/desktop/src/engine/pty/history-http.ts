import { TERMINAL_HISTORY_SNAPSHOT_PATH } from "../../../shared/terminal-history";
import type { LocalHttpResponse } from "../transport/local";
import type { TerminalRegistry } from "./registry";
import type { PtyService } from "./service";

export async function readTerminalHistoryResponse(
  url: URL,
  pty: PtyService,
  registry: TerminalRegistry,
): Promise<LocalHttpResponse | null> {
  if (url.pathname !== TERMINAL_HISTORY_SNAPSHOT_PATH) return null;
  const id = url.searchParams.get("id");
  if (!id || id.length > 256 || !registry.has(id)) return null;
  const snapshot = await pty.historyText(id);
  if (!snapshot || !registry.has(id)) return null;
  return {
    status: 200,
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" },
    body: Buffer.from(JSON.stringify({ id, ...snapshot })),
  };
}
