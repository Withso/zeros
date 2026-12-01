import { createDesignCaptureRenderer } from "./capture-client";
import path from "node:path";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { CLOUD_EXECUTION_NOTICE, composerModeInstruction } from "@zeros/protocol/composer-mode";
import { wrapSystemInstruction } from "@zeros/protocol/system-instructions";
import type {
  AgentSessionToolFactory,
  AgentSessionToolInput,
  AgentSessionTools,
  AgentWorkspaceTools,
} from "../agents/session-tools";
import { getWorkspaceById, type Workspace } from "../git";
import { opSettingsResolve } from "../settings/ops";
import type { DesignCodeToolTarget } from "./code-tools";
import { ConversationDesignTools, designPromptContext } from "./conversation-tools";
import type { ConversationModePort } from "./conversation-mode";
import {
  DESIGN_AGENT_CAPABILITY_ENV,
  DesignAgentMcpServer,
} from "./design-agent-mcp";
import {
  discoverDesignDirectories,
  resolveDesignDirectoryPointerState,
} from "./directory";
import {
  designDirectoryEntry,
  legacyDesignDirectoryId,
  designDirectoryFromSettings,
} from "./metadata";
import { hasInvalidDesignSettings } from "./directory-path";
import { DesignTargetError } from "./target-error";

/** Resolve once by registered owner. Tool arguments never choose a cwd or
 * workspace. A missing/ambiguous Design document leaves normal Code usable. */
interface TargetOptions {
  cloudWorker?: boolean;
  resolveWorkspace?: (id: string) => Workspace | null;
  workspaceIdForCwd?: (cwd: string) => string | null;
}
export async function resolveCodeDesignTarget(
  input: AgentSessionToolInput,
  options: TargetOptions = {},
): Promise<DesignCodeToolTarget | null> {
  if (!input.workspaceId) return null;
  const resolveWorkspace = options.resolveWorkspace ?? getWorkspaceById;
  const workspace = resolveWorkspace(input.workspaceId);
  if (
    !workspace ||
    workspace.archivedAt != null ||
    (!options.cloudWorker && workspace.placement === "cloud")
  )
    return null;
  if (
    options.workspaceIdForCwd &&
    options.workspaceIdForCwd(input.cwd) !== workspace.id
  )
    return null;
  const [cwd, root] = await Promise.all([
    realpath(input.cwd),
    realpath(workspace.path),
  ]);
  if (cwd !== root && !cwd.startsWith(`${root}${path.sep}`)) return null;
  const pointer = await resolveDesignDirectoryPointerState({
    repoRoot: workspace.repoRoot,
    workspacePath: workspace.path,
  });
  if (!pointer.valid) return null;
  const directories = await discoverDesignDirectories(workspace.path);
  const directory = pointer.configured
    ? pointer.directory
    : directories.length === 1
      ? directories[0]
      : undefined;
  if (!directory || !directories.includes(directory)) return null;
  const identity = () => designDirectoryEntry(workspace.path, directory) ??
    (existsSync(path.join(workspace.path, directory, ".zeros-canvas.json"))
      ? { id: legacyDesignDirectoryId(directory), path: directory } : undefined);
  const entry = identity();
  if (!entry) return null;
  const assertCurrent = (inspection = false) => {
    input.signal.throwIfAborted();
    if (
      options.workspaceIdForCwd &&
      options.workspaceIdForCwd(input.cwd) !== workspace.id
    ) {
      throw new DesignTargetError(
        "Design workspace authority changed; reopen the Code session.",
      );
    }
    const current = resolveWorkspace(workspace.id);
    if (
      !current ||
      current.archivedAt !== null ||
      current.path !== workspace.path ||
      current.repoRoot !== workspace.repoRoot ||
      current.placement !== workspace.placement ||
      current.organizationId !== workspace.organizationId
    )
      throw new DesignTargetError(
        "Design workspace authority changed; reopen the Code session.",
      );
    try {
      if (identity()?.id !== entry.id)
        throw new DesignTargetError(
          "Design directory was removed or replaced; reopen the Code session.",
        );
      const settings = opSettingsResolve(workspace.path, workspace.repoRoot);
      if (hasInvalidDesignSettings(settings.warnings))
        throw new DesignTargetError("Design directory settings are invalid.");
      const selected = designDirectoryFromSettings(
        workspace.path,
        settings.effective,
      );
      if (
        (selected && selected !== directory) ||
        (pointer.configured && !selected)
      )
        throw new DesignTargetError(
          "Design directory selection changed; reopen the Code session.",
        );
    } catch (error) {
      if (!inspection || error instanceof DesignTargetError) throw error;
    }
  };
  return {
    workspaceId: workspace.id,
    workspacePath: workspace.path,
    directory,
    directoryId: entry.id,
    actorId: input.conversationId ?? input.executionId,
    assertCurrent,
    assertInspectionCurrent: () => assertCurrent(true),
  };
}

/** A fixed process-wide ceiling bounds sockets and retained document history.
 * Browsers/capture are deliberately not advertised without a qualified host. */
export class DesignCodeToolAdmissions {
  private count = 0;
  constructor(
    private readonly options: {
      cloudWorker?: boolean;
      onChanged?: (workspaceId: string) => void;
      workspaceTools?: (input: AgentSessionToolInput) => Promise<AgentWorkspaceTools | null> | AgentWorkspaceTools | null;
      mode?: (input: AgentSessionToolInput) => ConversationModePort;
      resolveTarget?: (
        input: AgentSessionToolInput,
      ) => Promise<DesignCodeToolTarget | null>;
    } & TargetOptions = {},
  ) {}

  private unavailable(input: AgentSessionToolInput, reason: string, nativeAllowed = false, assertOwner: () => void = () => {}): AgentSessionTools | null {
    const mode = this.options.mode?.(input);
    if (!mode) return null;
    if (nativeAllowed && !this.options.cloudWorker) {
      const local = new ConversationDesignTools({
        agentId: input.agentId, mode, assertOwner: () => { input.signal.throwIfAborted(); assertOwner(); },
        resolveTarget: () => (this.options.resolveTarget ?? ((value) => resolveCodeDesignTarget(value, this.options)))(input),
      });
      return {
        env: {}, mcpServers: [],
        prepareNativeDesignBrief: () => local.preparePrompt({ native: true }),
        preparePrompt: preparation => local.preparePrompt(preparation),
        beginPrompt: () => local.beginPrompt(), cancel: () => local.cancel(),
        suspend: () => local.suspend(), revoke: () => local.dispose(),
        dispose: async () => local.dispose(),
      };
    }
    // Local and cloud author natively; the API is an optional helper.
    let revoked = false;
    return {
      env: {},
      mcpServers: [],
      preparePrompt: async () => {
        input.signal.throwIfAborted();
        assertOwner();
        if (revoked) throw new Error("Session tools were retired.");
        const assertCurrent = () => {
          input.signal.throwIfAborted();
          assertOwner();
          mode.get(); // Validates the bound conversation even without an MCP transport.
          if (revoked) throw new Error("Session tools were retired.");
        };
        const context = nativeAllowed ? await designPromptContext(() => (this.options.resolveTarget ?? ((value) => resolveCodeDesignTarget(value, this.options)))(input), assertCurrent) : reason;
        assertCurrent();
        const notice = this.options.cloudWorker ? ` ${CLOUD_EXECUTION_NOTICE}` : "";
        return wrapSystemInstruction(`${composerModeInstruction("code")}${notice} ${context} Design API tools are unavailable in this execution. ${reason}`);
      },
      revoke: () => { revoked = true; },
      dispose: async () => { revoked = true; },
    };
  }

  readonly admit: AgentSessionToolFactory = async (
    input,
  ): Promise<AgentSessionTools | null> => {
    input.signal.throwIfAborted();
    if (this.count >= 16)
      return this.unavailable(input, "Close an unused agent execution and reopen this conversation to reconnect the Design API.", true);
    this.count += 1;
    let handler: ConversationDesignTools | undefined;
    let server: DesignAgentMcpServer | undefined;
    let released = false;
    const release = () => {
      if (!released) {
        released = true;
        this.count -= 1;
      }
    };
    try {
      const resolveTarget = () => (this.options.resolveTarget ??
        ((value) => resolveCodeDesignTarget(value, this.options)))(input);
      // A broken Design registration must not prevent a Code session from
      // opening. Prompt/tool discovery retries it; owner checks remain below.
      const target = await resolveTarget().catch(() => null);
      const workspaceTools = await this.options.workspaceTools?.(input) ?? undefined;
      input.signal.throwIfAborted();
      const resolveWorkspace = this.options.resolveWorkspace ?? getWorkspaceById;
      const workspace = input.workspaceId ? resolveWorkspace(input.workspaceId) : null;
      if (!target && !workspaceTools && (!workspace || workspace.archivedAt != null ||
          (!this.options.cloudWorker && workspace.placement === "cloud"))) {
        release();
        return this.unavailable(input, "Open this conversation in an active registered workspace.");
      }
      const workspacePath = workspace?.path ?? target?.workspacePath ?? workspaceTools!.workspacePath;
      const workspaceId = workspace?.id ?? target?.workspaceId ?? workspaceTools!.workspaceId;
      const [cwd, root] = await Promise.all([realpath(input.cwd), realpath(workspacePath)]);
      if (cwd !== root && !cwd.startsWith(`${root}${path.sep}`)) {
        release();
        return this.unavailable(input, "The conversation folder is outside its registered workspace.");
      }
      const assertOwner = () => {
        input.signal.throwIfAborted();
        workspaceTools?.assertCurrent();
        const current = resolveWorkspace(workspaceId);
        if (workspace && (!current || current.archivedAt != null ||
            current.path !== workspace.path || current.repoRoot !== workspace.repoRoot ||
            current.placement !== workspace.placement || current.organizationId !== workspace.organizationId))
          throw new Error("The workspace owning these Design tools changed.");
        if (!workspaceTools && this.options.workspaceIdForCwd && this.options.workspaceIdForCwd(input.cwd) !== workspaceId)
          throw new Error("The workspace owning these Design tools changed.");
      };
      assertOwner();
      handler = new ConversationDesignTools({
        agentId: input.agentId,
        mode: this.options.mode?.(input) ?? {
          get: () => ({ mode: "code", revision: 0 }),
          set: () => { throw new Error("A conversation is required to switch Design mode."); },
        },
        assertOwner,
        resolveTarget,
        // Cloud workers author like Local ones, in their VM checkout.
        authoringMethod: "native",
        ...(this.options.cloudWorker ? { executionNotice: CLOUD_EXECUTION_NOTICE } : {}),
        renderer: createDesignCaptureRenderer(workspacePath),
        onChanged: () => this.options.onChanged?.(workspaceId),
        workspaceTools,
      });
      server = new DesignAgentMcpServer({ handler, token: handler.token });
      try {
        await server.start();
      } catch {
        handler.dispose();
        await server.stop();
        release();
        input.signal.throwIfAborted();
        assertOwner();
        return this.unavailable(input, "The Design API connection could not start. Reopen the conversation to reconnect helpers.", true, assertOwner);
      }
      input.signal.throwIfAborted();
      const admittedHandler = handler;
      const admittedServer = server;
      let disposal: Promise<void> | undefined;
      return {
        env: { [DESIGN_AGENT_CAPABILITY_ENV]: `Bearer ${handler.token}` },
        mcpServers: [server.registration],
        prepareNativeDesignBrief: () => admittedHandler.preparePrompt({ native: true }),
        preparePrompt: preparation => admittedHandler.preparePrompt(preparation),
        beginPrompt: () => admittedHandler.beginPrompt(),
        cancel: () => admittedHandler.cancel(),
        suspend: () => admittedHandler.suspend(),
        listedMcpServers: () => (admittedServer.listedTools ? [admittedServer.name] : []),
        revoke: () => admittedHandler.dispose(),
        dispose: () => {
          admittedHandler.dispose();
          return (disposal ??= admittedServer.stop().finally(release));
        },
      };
    } catch (error) {
      handler?.dispose();
      await server?.stop();
      release();
      throw error;
    }
  };
}
