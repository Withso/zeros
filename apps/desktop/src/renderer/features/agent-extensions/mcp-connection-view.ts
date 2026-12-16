import type { McpProbeResult } from "./mcp-server-editor";
import { secureDraftFromServer, transportOf, type RawServer } from "./mcp-server-model";

export interface McpConnectionView {
  label: string;
  hint: string;
  tone: "neutral" | "success" | "warning" | "error";
  action?: "connect" | "check";
  /** What went wrong, for surfaces that name each kind (Cust-MCP-Signin #3). */
  problem?: "rejected" | "unreachable" | "protocol" | "tools" | "details";
  /** With action "connect": why signing in can't simply resume. A saved
   * sign-in "expired"; the server needs its own OAuth app ("client", D33); or
   * it allows sign-in only on localhost ("redirect", D34). */
  signIn?: McpSignInReason;
}
export type McpSignInReason = "expired" | "client" | "redirect";

const SIGN_IN_HINT: Record<McpSignInReason, string> = {
  expired: "The sign-in expired. Sign in again to use this server.",
  client: "This server needs its own OAuth app.",
  redirect: "This server only allows sign-in on this computer.",
};

/** Configuration, authorization and a successful MCP check are distinct facts.
 * Every surface uses the same next step; a 401 with API headers is not OAuth. */
export function mcpConnectionView(server: RawServer, result?: McpProbeResult, status?: string, signIn?: McpSignInReason): McpConnectionView {
  if (server.enabled === false) return { label: "Disabled", hint: "Enable this server in the list to use it with your agents.", tone: "neutral" };
  if (transportOf(server) === "stdio") {
    // A command runs only when a chat starts it: the engine's connection check
    // refuses commands, so only a start failure the engine reports changes this
    // (Cust-MCP-States #4).
    if (status === "error") return { label: "Couldn’t start", hint: "The command didn’t start. Check it, then start a new chat.", tone: "error", action: "check" };
    return { label: "Starts with agent", hint: "This server starts when an agent uses it in the selected project.", tone: "neutral" };
  }
  if (result?.status === "connected" || (!result && status === "connected")) return {
    label: "Connected", tone: "success", action: "check",
    hint: result?.toolCount !== undefined ? `${result.toolCount} ${result.toolCount === 1 ? "tool" : "tools"} available.` : "The last connection succeeded.",
  };
  // Legacy definitions can omit auth while supplying API-key headers. Use the
  // editor's inference, but keep an explicit draft method (including none).
  const auth = server.auth ?? secureDraftFromServer(server).auth;
  if (result?.status === "needs-auth" || (!result && status === "needs-auth")) return auth === "header"
    ? { label: "Check API key", hint: "The server rejected the credentials. Check your API key headers and try again.", tone: "error", action: "check", problem: "rejected" }
    : { label: "Sign-in required", hint: signIn ? SIGN_IN_HINT[signIn] : "Connect your account to use this server.", tone: "warning", action: "connect",
      ...(signIn ? { signIn } : {}) };
  if (result?.status === "failed" || (!result && status === "error")) {
    const stage = result?.stages.find(row => row.status === "failed")?.stage;
    return { label: "Connection failed", tone: "error", action: "check",
      problem: stage === "validation" ? "details" : stage === "tools" ? "tools" : stage === "initialize" ? "protocol" : "unreachable",
      hint:
      stage === "validation" ? "Check the server details and credentials, then try again."
        : stage === "tools" ? "The server connected, but its tools could not be loaded. Try again."
          : stage === "initialize" ? "The server did not accept the MCP connection. Check its URL and try again."
            : "Couldn’t reach the server. Check the URL.",
    };
  }
  return { label: "Needs connection", tone: "neutral", action: server.auth === "oauth" ? "connect" : "check",
    hint: server.auth === "oauth" ? "Connect your account to use this server." : "Connect to check this server and load its tools.",
  };
}
