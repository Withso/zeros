import { createHash } from "node:crypto";
import type { SessionToolsSnapshot } from "./agent-extensions";

type Connection = SessionToolsSnapshot["entries"][number];
type CodexConnection = Omit<Connection, "status"> & {
  status: Connection["status"] | "deferred";
  environmentId?: string;
  toolCount?: number;
};
type CodexConnections = Omit<SessionToolsSnapshot, "entries"> & {
  entries: CodexConnection[];
};

export function legacyCodexConnections(
  entries: CodexConnection[],
): Connection[] {
  return entries.map(({ environmentId: _scope, toolCount: _count, status, ...entry }) => ({
    ...entry,
    status: status === "deferred" ? "connecting" : status,
  }));
}

type Status = {
  name: string;
  runtimeStatus?: string | null;
  environmentId?: string | null;
  authStatus?: string;
  toolsError?: string | null;
  tools?: Record<string, unknown> | null;
};
export type McpStatusPage = { data: Status[]; nextCursor?: string | null };

export async function readCodexConnections(
  pageOf: (
    cursor: string | undefined,
    timeoutMs: number,
  ) => Promise<McpStatusPage>,
): Promise<CodexConnections> {
  const entries = new Map<string, CodexConnection>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  const deadline = Date.now() + 8_000;
  for (let page = 0; page < 10; page++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Tool status timed out.");
    const result = await pageOf(cursor, Math.min(3_000, remaining));
    for (const server of result.data) {
      if (
        !server.name ||
        server.name.length > 512 ||
        (server.environmentId?.length ?? 0) > 512
      )
        continue;
      if (server.runtimeStatus === "disabled") continue;
      // A connected transport can still have no usable tool catalog. Null is
      // a successful discovery (including an empty or cached catalog). Codex's
      // error text can carry paths, URLs or credentials, so it is not shown.
      const toolsError =
        typeof server.toolsError === "string"
          ? "Codex could not load this server's tools."
          : "";
      const status =
        server.runtimeStatus === "authenticationRequired"
          ? "needs-auth"
          : toolsError
            ? "error"
            : server.runtimeStatus === "connected"
              ? "connected"
              : server.runtimeStatus === "notStarted"
                ? "deferred"
                : server.runtimeStatus === "starting"
                  ? "connecting"
                  : "error";
      const scope = server.environmentId;
      const id = scope
        ? "@env/" +
          createHash("sha256")
            .update(JSON.stringify([server.name, scope]))
            .digest("hex")
        : server.name;
      entries.set(id, {
        id,
        ...(scope ? { environmentId: scope } : {}),
        name: server.name,
        status,
        ...(status === "connected" && server.tools && typeof server.tools === "object"
          ? { toolCount: Math.min(Object.keys(server.tools).length, 100_000) }
          : {}),
        ...(status === "needs-auth" && server.authStatus === "notLoggedIn"
          ? { canAuthenticate: true }
          : {}),
        ...(toolsError
          ? { detail: toolsError }
          : server.runtimeStatus == null
            ? { detail: "Codex has not confirmed this connection." }
            : {}),
      });
    }
    if (!result.nextCursor)
      return { entries: [...entries.values()], state: "ready" };
    if (seen.has(result.nextCursor)) break;
    seen.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  return {
    entries: [...entries.values()],
    state: "partial",
    detail: "The provider returned an incomplete tool list.",
  };
}
