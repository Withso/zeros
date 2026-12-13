import { randomBytes, timingSafeEqual } from "node:crypto";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  WORKSPACE_READ_TOOL_DEFINITIONS,
  WORKSPACE_TOOLS_SERVER,
  callWorkspaceReadTool,
  isWorkspaceReadTool,
  type WorkspaceReadToolPorts,
} from "@zeros/protocol/workspace-read-tools";
import { DesignAgentMcpServer, type DesignMcpToolHandler } from "../design/design-agent-mcp";
import type { AgentSessionToolFactory, AgentSessionToolInput, AgentSessionTools } from "./session-tools";

export const ZEROS_WORKSPACE_TOOLS_ENV = "ZEROS_WORKSPACE_TOOLS_CAPABILITY" as const;
// Process-wide ceiling on admitted executions, matching Design admissions.
const MAX_ADMITTED_EXECUTIONS = 16;

/** One Local workspace owner, bound once at admission. */
export interface LocalWorkspaceReadScope {
  readonly workspaceId: string;
  readonly workspacePath: string;
  /** Throws once the owner was removed, relocated or archived. */
  assertCurrent(): void;
}

export interface LocalWorkspaceReadHost {
  /** Null for cloud placements and folders that no Local workspace owns. */
  scope(input: AgentSessionToolInput): LocalWorkspaceReadScope | null;
  terminalOutput(scope: LocalWorkspaceReadScope, input: Parameters<WorkspaceReadToolPorts["terminalOutput"]>[0]): ReturnType<WorkspaceReadToolPorts["terminalOutput"]>;
  diff(scope: LocalWorkspaceReadScope, input: Parameters<WorkspaceReadToolPorts["diff"]>[0]): ReturnType<WorkspaceReadToolPorts["diff"]>;
}

class LocalWorkspaceReadTools implements DesignMcpToolHandler {
  readonly token = randomBytes(32).toString("base64url");
  private readonly retired = new AbortController();

  constructor(private readonly scope: LocalWorkspaceReadScope, private readonly host: LocalWorkspaceReadHost) {}

  private assertCurrent(): void {
    this.retired.signal.throwIfAborted();
    try {
      this.scope.assertCurrent();
    } catch {
      throw new Error("The workspace that owns these tools changed. Reopen the conversation.");
    }
  }

  assertActive(token: string): void {
    const supplied = Buffer.from(token);
    const expected = Buffer.from(this.token);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      throw new Error("Invalid workspace tool authority.");
    this.assertCurrent();
  }

  listTools(): Tool[] {
    this.assertCurrent();
    return WORKSPACE_READ_TOOL_DEFINITIONS.map((tool) => ({ ...tool })) as Tool[];
  }

  async callTool(name: string, raw: unknown, signal: AbortSignal): Promise<CallToolResult> {
    const assertCurrent = () => {
      signal.throwIfAborted();
      this.assertCurrent();
    };
    assertCurrent();
    if (!isWorkspaceReadTool(name)) throw new Error("Unknown workspace tool.");
    return callWorkspaceReadTool(name, raw, {
      assertCurrent,
      terminalOutput: (input) => this.host.terminalOutput(this.scope, input),
      diff: (input) => this.host.diff(this.scope, input),
    });
  }

  dispose(): void {
    this.retired.abort();
  }
}

/** Admit the read-only `zeros_workspace` tools (terminal output and the
 * workspace diff) for Local workspace chats, under the same server and tool
 * names the cloud worker serves. Cloud placements get them from their worker. */
export class WorkspaceReadToolAdmissions {
  private count = 0;

  constructor(private readonly host: LocalWorkspaceReadHost) {}

  readonly admit: AgentSessionToolFactory = async (input): Promise<AgentSessionTools | null> => {
    input.signal.throwIfAborted();
    if (this.count >= MAX_ADMITTED_EXECUTIONS) return null;
    const scope = this.host.scope(input);
    if (!scope) return null;
    this.count += 1;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        this.count -= 1;
      }
    };
    const tools = new LocalWorkspaceReadTools(scope, this.host);
    const server = new DesignAgentMcpServer({
      handler: tools,
      token: tools.token,
      name: WORKSPACE_TOOLS_SERVER,
      credentialEnv: ZEROS_WORKSPACE_TOOLS_ENV,
    });
    try {
      await server.start();
    } catch {
      // These tools are optional; the agent still starts without them.
      tools.dispose();
      await server.stop();
      release();
      return null;
    }
    if (input.signal.aborted) {
      tools.dispose();
      await server.stop();
      release();
      input.signal.throwIfAborted();
    }
    let disposal: Promise<void> | undefined;
    return {
      env: { [ZEROS_WORKSPACE_TOOLS_ENV]: `Bearer ${tools.token}` },
      mcpServers: [server.registration],
      listedMcpServers: () => (server.listedTools ? [server.name] : []),
      revoke: () => tools.dispose(),
      dispose: () => {
        tools.dispose();
        return (disposal ??= server.stop().finally(release));
      },
    };
  };
}
