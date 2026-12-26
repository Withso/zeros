import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { DesignHeadlessRenderer } from "@zeros/design-web";
import {
  composerModeInstruction,
  type DesignAuthoringMethod,
} from "@zeros/protocol/composer-mode";
import { wrapSystemInstruction } from "@zeros/protocol/system-instructions";
import { DESIGN_TOOL_DEFINITIONS, type DesignToolName } from "@zeros/design-runtime/agent-tools";
import type { DesignAgentCaller, DesignAgentService } from "./agent-service";
import { callDesignAgentTool, isDesignAgentTool } from "./agent-tool-calls";
import {
  DesignCodeTools,
  designCodeToolDefinitions,
  isDesignWriteTool,
  type DesignCodeToolTarget,
} from "./code-tools";
import type { DesignMcpToolHandler } from "./design-agent-mcp";
import type { ConversationModePort } from "./conversation-mode";
import { readDirectoryDesignManifest } from "./metadata";
import { deliveredDesignSkillFile } from "../agents/zeros-skills";
import { openDesignVerification } from "./verification-service";
import { readDesignPageContext } from "./page-selection";
import { DesignTargetError } from "./target-error";
import { VisualizationTools, visualizeDefinitions } from "@zeros/protocol/visualize-tools";
import type { AgentWorkspaceTools } from "../agents/session-tools";

/** Registration migration is an explicit Design authoring action. Merely
 * inspecting a legacy branch never rewrites its checked-out metadata. */
export async function nativeDesignContext(target: DesignCodeToolTarget | null, assertCurrent: () => void = () => {}): Promise<string> {
  assertCurrent();
  if (!target)
    return "No unique active Design directory is selected. Use Create design directory or select one in the Design tab before authoring; do not guess or create registration files yourself.";
  const assertTarget = () =>
    target.assertInspectionCurrent
      ? target.assertInspectionCurrent()
      : target.assertCurrent();
  assertTarget();
  const context = await readDesignPageContext(target);
  assertCurrent();
  assertTarget();
  const directory = `Active Design directory (relative to workspace ${JSON.stringify(target.workspacePath)}): ${JSON.stringify(target.directory)}. Its registration ID is ${JSON.stringify(target.directoryId)}.`;
  if (!context.pages)
    return `${directory}\nPages unavailable: ${context.pagesError}. Repair the existing metadata before authoring Design frames; preserve directory/frame IDs.`;
  const active = context.pages.find(
    (page) => page.id === context.activePageId,
  )!;
  const location = active.folder
    ? `${active.folder}/`
    : "the Design root (legacy layout)";
  const selection = context.hinted
    ? `The user is viewing page ${JSON.stringify(active.title)} (pageId ${JSON.stringify(active.id)}, folder ${JSON.stringify(location)}); add new frames there unless the user says otherwise.`
    : context.pages.length > 1
      ? `No current page hint is available; default to the first page ${JSON.stringify(active.title)} (pageId ${JSON.stringify(active.id)}, folder ${JSON.stringify(location)}) unless the user says otherwise.`
      : `Active page: ${JSON.stringify(active.title)} (pageId ${JSON.stringify(active.id)}, folder ${JSON.stringify(location)}).`;
  return `${directory}\nPages: ${JSON.stringify(context.pages.map(({ id, title, folder }) => ({ id, title, folder })))}. ${selection} API frame creation/duplication must supply pageId when several pages exist; the hint never selects a mutation target.`;
}

/** Design discovery is optional for local prompts, including conflict repair.
 * Ownership and cancellation must still be checked after a failed lookup. */
export async function designPromptContext(
  resolveTarget: () => Promise<DesignCodeToolTarget | null>,
  assertCurrent: () => void,
  authoringMethod: DesignAuthoringMethod = "native",
  nativeVerification = authoringMethod === "native",
): Promise<string> {
  assertCurrent();
  let target: DesignCodeToolTarget | null = null;
  try {
    target = await resolveTarget();
    const skill = target ? deliveredDesignSkillFile() : null;
    const context = `${await nativeDesignContext(target, assertCurrent)}${skill
      ? `\nRead the Zeros Design skill before Design work: '${skill}'. Its table names the page under reference/ beside it to read first for each task: format, styling, editor, states, craft, verify and implement.`
      : ""}`;
    if (!nativeVerification || !target || !readDirectoryDesignManifest(target.workspacePath, target.directory)) return context;
    const verification = await openDesignVerification(target);
    assertCurrent();
    return `${context}\nNative frame verification is available through ordinary shell commands: ${verification.command} <list|styles|validate|capture|preview> --url '${verification.url}' --frame '<page.folder>/<name>.html'. Omit --frame for list and styles; styles reports each imported style source's status and exits 1 on errors. Capture requires --output '<png-output-path>'; use --revision to require a previously validated source revision. Capture and preview show the default theme; add --theme <id> for another theme the canvas Themes menu offers. ${verification.captureAvailable ? "Capture uses the native PNG renderer; inspect its saved PNG with your normal image tool." : "PNG capture is unavailable on this host; validation and the HTTP preview remain available."} Preview returns an HTTP URL using the canvas's sanitized HTML/CSS and assets. Use the browser actually available through your provider's native browser tooling; do not assume an iab backend exists or navigate to file://. A successful lint or capture is not proof of visual inspection or application behavior. Verification URLs expire after 30 minutes; request fresh frame context if expired.`;
  } catch (error) {
    assertCurrent();
    if (target?.assertInspectionCurrent) target.assertInspectionCurrent();
    else target?.assertCurrent();
    if (error instanceof DesignTargetError) throw error;
    const unavailable = `Pages unavailable: ${error instanceof Error ? error.message : String(error)}. `;
    return authoringMethod === "native"
      ? unavailable +
          "The Design canvas or registration is currently unavailable. Normal tools remain available to inspect and repair the existing source and Git conflicts. Preserve directory/frame IDs; do not recreate registration to bypass a conflict. Refresh the canvas after resolving the source."
      : unavailable +
          "Design inspection is currently unavailable. Resolve the Design directory configuration before using Design tools.";
  }
}

/** Local turns carry only what changes between turns. How the Design tab works
 * lives in the zeros-design skill, and repository guidance takes precedence. */
export async function localDesignContext(
  resolveTarget: () => Promise<DesignCodeToolTarget | null>,
  assertCurrent: () => void,
  nativeVerification = true,
): Promise<string> {
  assertCurrent();
  let target: DesignCodeToolTarget | null = null;
  try {
    target = await resolveTarget();
    assertCurrent();
    if (!target) return "";
    const assertTarget = target.assertInspectionCurrent ?? target.assertCurrent;
    assertTarget();
    const context = await readDesignPageContext(target);
    assertCurrent();
    assertTarget();
    const folder = `Zeros Design folder ${JSON.stringify(target.directory)}`;
    if (!context.pages)
      return `${folder}: pages unavailable (${context.pagesError}). Repair its existing metadata before authoring; keep directory and frame IDs.`;
    const page = context.pages.find((candidate) => candidate.id === context.activePageId)!;
    const location = page.folder ? `${page.folder}/` : "the Design root";
    const open = context.hinted || context.pages.length === 1 ? "" : " (no page is open in the Design tab)";
    const skill = deliveredDesignSkillFile();
    const lines = [
      `${folder}, page ${JSON.stringify(page.title)} in ${location}${open}.`,
      `Use the zeros-design skill${skill ? ` (${skill})` : ""} for how the Design tab works; this repository's own rules, skills and design system come first.`,
    ];
    if (nativeVerification && readDirectoryDesignManifest(target.workspacePath, target.directory)) {
      const verification = await openDesignVerification(target);
      assertCurrent();
      lines.push(`Verify: ${verification.command} validate --url '${verification.url}' --frame '<page.folder>/<name>.html'${verification.captureAvailable ? "; capture adds --output '<png>' [--theme <id>]" : ""}.`);
    }
    return lines.join("\n");
  } catch (error) {
    assertCurrent();
    (target?.assertInspectionCurrent ?? target?.assertCurrent)?.();
    if (error instanceof DesignTargetError) throw error;
    return `Zeros Design pages unavailable: ${error instanceof Error ? error.message : String(error)}. Inspect and repair existing source before authoring; keep directory and frame IDs.`;
  }
}

const deferred = new Set([
  "design_proposal_create",
  "design_proposal_resolve",
  "design_result_create",
  "design_result_list",
  "design_result_read",
]);
const textResult = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value) }],
});
const DIRECTORY_CHANGING =
  "The Design directory is changing. Retry after the directory operation finishes.";
function resumeWaiter(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

export class ConversationDesignTools implements DesignMcpToolHandler {
  private readonly visualizations = new VisualizationTools();
  readonly token = randomBytes(32).toString("hex");
  private readonly abort = new AbortController();
  private turn = new AbortController();
  /** Names the agent's turn in each change it makes. */
  private turnId = randomUUID();
  private handler?: DesignCodeTools;
  private ready?: Promise<DesignCodeTools | null>;
  private document = new AbortController();
  private paused = 0;
  /** Settles when the last directory transition resumes these grants. */
  private resumed?: { promise: Promise<void>; resolve: () => void };
  private directoryAcknowledged = false;

  constructor(
    private readonly options: {
      mode: ConversationModePort;
      assertOwner(): void;
      resolveTarget(): Promise<DesignCodeToolTarget | null>;
      authoringMethod?: DesignAuthoringMethod;
      nativeVerification?: boolean;
      /** Placement context appended to the composer instruction (cloud). */
      executionNotice?: string;
      renderer?: DesignHeadlessRenderer;
      onChanged?: () => void;
      workspaceTools?: AgentWorkspaceTools;
      /** Lists the four short tools instead of the long list, whose names go on working. */
      agents?: { service: DesignAgentService; caller: DesignAgentCaller };
    },
  ) {}

  assertActive(token: string): void {
    const supplied = Buffer.from(token);
    const expected = Buffer.from(this.token);
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      throw new Error("Invalid Design authority.");
    this.abort.signal.throwIfAborted();
    this.options.assertOwner();
    this.options.mode.get(); // Also validates the persistent conversation owner.
    this.options.workspaceTools?.assertCurrent();
  }

  dispose(): void {
    this.abort.abort();
    this.handler?.dispose();
  }

  cancel(): void {
    this.turn.abort();
  }

  beginPrompt(): void {
    this.turnId = randomUUID();
    if (this.turn.signal.aborted) this.turn = new AbortController();
  }

  suspend(): () => void {
    this.paused += 1;
    // Name the transition so an interrupted tool call explains itself.
    this.document.abort(new DOMException(DIRECTORY_CHANGING, "AbortError"));
    this.handler?.dispose();
    this.handler = undefined;
    this.directoryAcknowledged = false;
    this.ready = undefined;
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (--this.paused > 0) return;
      this.document = new AbortController();
      this.resumed?.resolve();
      this.resumed = undefined;
    };
  }

  /** A transition always resumes the grants it suspends, so hold the prompt
   * until then instead of failing it. Stop and disposal still end the wait. */
  private async untilResumed(turn: AbortSignal): Promise<void> {
    const ended = AbortSignal.any([this.abort.signal, turn]);
    ended.throwIfAborted();
    this.resumed ??= resumeWaiter();
    const resumed = this.resumed.promise;
    await new Promise<void>((resolve, reject) => {
      const end = () => reject(ended.reason);
      ended.addEventListener("abort", end, { once: true });
      void resumed.then(() => {
        ended.removeEventListener("abort", end);
        resolve();
      });
    });
  }

  async preparePrompt(): Promise<string> {
    // Every attempt belongs to the turn this preparation started in.
    const turn = this.turn.signal;
    for (;;) {
      this.assertActive(this.token);
      turn.throwIfAborted();
      if (this.paused) {
        await this.untilResumed(turn);
        continue;
      }
      const document = this.document.signal;
      try {
        return await this.prepareCurrentPrompt(turn, document);
      } catch (error) {
        // A transition that began mid-preparation retires only this attempt.
        if (!document.aborted || this.abort.signal.aborted || turn.aborted)
          throw error;
      }
    }
  }

  private async prepareCurrentPrompt(
    turn: AbortSignal,
    document: AbortSignal,
  ): Promise<string> {
    const generation = AbortSignal.any([turn, document]);
    const assertCurrent = () => {
      this.assertActive(this.token);
      generation.throwIfAborted();
      if (this.paused) throw new Error(DIRECTORY_CHANGING);
    };
    if (this.options.authoringMethod !== "api" && !this.options.executionNotice) {
      const context = await localDesignContext(() => this.options.resolveTarget(), assertCurrent, this.options.nativeVerification ?? true);
      assertCurrent();
      return wrapSystemInstruction(context);
    }
    const context = await designPromptContext(() => this.options.resolveTarget(), assertCurrent, this.options.authoringMethod, this.options.nativeVerification);
    assertCurrent();
    return wrapSystemInstruction(`${this.instruction()} ${context}`);
  }

  private instruction(): string {
    const instruction = composerModeInstruction("code", undefined, this.options.authoringMethod);
    return this.options.executionNotice ? `${instruction} ${this.options.executionNotice}` : instruction;
  }

  listTools(): Tool[] {
    return [
      ...(this.options.workspaceTools?.listTools() ?? []),
      ...visualizeDefinitions,
      ...(this.options.agents ? DESIGN_TOOL_DEFINITIONS : this.codeTools()),
    ];
  }

  waitForPlace(name: string): AbortSignal | undefined {
    if (this.options.agents && isDesignAgentTool(name))
      return AbortSignal.any([this.abort.signal, this.turn.signal]);
  }

  private codeTools(): Tool[] {
    return designCodeToolDefinitions(!!this.options.renderer).filter(
      (tool) => !deferred.has(tool.name),
    );
  }

  private async target(): Promise<DesignCodeTools | null> {
    if (this.handler) return this.handler;
    // Share a single first-document lookup. An absent directory is not cached:
    // Create design directory must work without rebuilding the conversation.
    if (!this.ready) {
      const generation = this.document.signal;
      const ready = this.options
        .resolveTarget()
        .then((target) => {
          generation.throwIfAborted();
          this.assertActive(this.token);
          if (!target) return null;
          this.handler = new DesignCodeTools(target, {
            requireDesignMode: false,
            renderer: this.options.renderer,
            onChanged: this.options.onChanged,
          });
          return this.handler;
        })
        .finally(() => {
          if (this.ready === ready) this.ready = undefined;
        });
      this.ready = ready;
    }
    return this.ready;
  }

  private async callAgentTool(
    { service, caller }: NonNullable<typeof this.options.agents>,
    name: DesignToolName,
    raw: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    const assertCurrent = () => {
      this.assertActive(this.token);
      signal.throwIfAborted();
    };
    const result = await callDesignAgentTool(service, name, raw, { ...caller, turn: this.turnId, assertCurrent }, signal);
    if (name === "design_change" && !result.isError) this.options.onChanged?.();
    return result;
  }

  async callTool(
    name: string,
    raw: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    this.assertActive(this.token);
    if (this.paused) throw new Error(DIRECTORY_CHANGING);
    const joined = AbortSignal.any([
      signal,
      this.abort.signal,
      this.turn.signal,
      this.document.signal,
    ]);
    joined.throwIfAborted();
    const visualization = this.visualizations.call(name, raw);
    if (visualization) return visualization;
    if (this.options.workspaceTools?.listTools().some((tool) => tool.name === name))
      return this.options.workspaceTools.callTool(name, raw, joined);
    if (this.options.agents && isDesignAgentTool(name))
      return this.callAgentTool(this.options.agents, name, raw, joined);
    if (!this.codeTools().some((tool) => tool.name === name))
      throw new Error("This Design tool is unavailable.");
    const writes = isDesignWriteTool(name, raw);
    let handler: DesignCodeTools | null;
    let pagesError: string | undefined;
    try {
      handler = await this.target();
    } catch (error) {
      this.assertActive(this.token);
      joined.throwIfAborted();
      if (name !== "design_capabilities" || error instanceof DesignTargetError)
        throw error;
      handler = null;
      pagesError = error instanceof Error ? error.message : String(error);
    }
    joined.throwIfAborted();
    if (name === "design_capabilities") {
      z.object({}).strict().parse(raw);
      const result = handler ? await handler.callTool(name, raw, joined) : null;
      const first = result?.content[0];
      const capabilities =
        first?.type === "text"
          ? JSON.parse(first.text)
          : {
              version: 1,
              directoryId: null,
              ...(pagesError
                ? { pages: null, activePageId: null, pagesError }
                : {}),
            };
      joined.throwIfAborted();
      this.directoryAcknowledged = !!handler && !capabilities.pagesError;
      return textResult({
        ...capabilities,
        tools: this.listTools().map((tool) => tool.name),
        designWritesEnabled: this.directoryAcknowledged,
        ...(!handler
          ? {
              instruction: pagesError
                ? "Repair the existing Design metadata or configuration, preserving directory/frame IDs, then call design_capabilities again in this conversation."
                : "Open the Design tab and use Create design directory, then call design_capabilities again in this conversation.",
            }
          : {}),
      });
    }
    if (!handler)
      throw new Error(
        "Create or select a design directory in the Design tab, then retry in this conversation.",
      );
    if (writes && !this.directoryAcknowledged)
      throw new Error(
        "Read design_capabilities for the active directory before editing designs.",
      );
    const result = await handler.callTool(name, raw, joined);
    if (name === "design_capture" && result.content[0]?.type === "text") {
      const { data, ...metadata } = JSON.parse(result.content[0].text);
      // Native MCP image content reaches the model and the existing bounded
      // tool-output renderer. Never syntax-highlight a megabyte of base64.
      return {
        content: [
          { type: "text", text: JSON.stringify(metadata) },
          { type: "image", data, mimeType: "image/png" },
        ],
      };
    }
    return result;
  }
}
