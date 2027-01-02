import { sessionServerToolAllowed, sessionServerTools, type SessionServerTools, type SessionTools } from "@zeros/protocol/session-tools";
import type { ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import type { GatewayBackend } from "../mcp-registry";
import type { McpToolLike } from "./aggregate";
import { isReadOnlyTool } from "./tool-permissions";

export function sessionMayUse(tools: SessionTools, backend: Pick<GatewayBackend, "name" | "serverId">, tool: McpToolLike): boolean {
  const allowed = sessionServerTools(tools, backend.serverId ?? backend.name);
  return allowed !== null && sessionServerToolAllowed(allowed, tool.name, isReadOnlyTool(tool));
}

/** What a server offers beside its tools, as far as it only reads. */
const READING = new Set(["resources/list", "resources/templates/list", "resources/read", "resources/subscribe", "resources/unsubscribe",
  "prompts/list", "prompts/get", "completion/complete"]);

/** One connection of a session that may use only some of a server's tools. Everything it doesn't know is refused. */
export class LimitedConnection {
  /** By tool: whether the server says that it only reads. Known only from its own lists. */
  private reads = new Map<string, boolean>();

  constructor(private readonly allowed: Exclude<SessionServerTools, "all">) {}

  /** Chosen single tools stand alone: a resource could hold what a tool left out gives. */
  passes(method: string): boolean {
    return method === "tools/list" || method === "tools/call" || (this.allowed === "read" && READING.has(method));
  }

  capabilities(offered: ServerCapabilities): ServerCapabilities {
    const kept = this.allowed === "read" ? ["tools", "logging", "resources", "prompts", "completions"] as const : ["tools", "logging"] as const;
    return Object.fromEntries(kept.flatMap((key) => offered[key] ? [[key, offered[key]]] : []));
  }

  /** Call before asking the server for its list, then with each answer: one that `forget` overtook teaches nothing. */
  listing(): <T extends McpToolLike>(tools: readonly T[]) => T[] {
    const reads = this.reads;
    return (tools) => {
      for (const tool of tools) reads.set(tool.name, reads.get(tool.name) !== false && isReadOnlyTool(tool));
      return tools.filter((tool) => sessionServerToolAllowed(this.allowed, tool.name, reads.get(tool.name) === true));
    };
  }

  /** `learn` reads the server's list, for a tool the agent calls before it was listed on this connection. */
  async mayCall(tool: string, learn: () => Promise<void>): Promise<boolean> {
    if (this.allowed === "read" && !this.knows(tool)) await learn();
    return sessionServerToolAllowed(this.allowed, tool, this.reads.get(tool) === true);
  }

  knows(tool: string): boolean { return this.reads.has(tool); }

  /** The server says that its tools changed, or this is a new connection to it. */
  forget(): void { this.reads = new Map(); }
}
