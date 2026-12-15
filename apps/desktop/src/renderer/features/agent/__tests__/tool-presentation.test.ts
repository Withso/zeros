import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AgentToolMessage } from "@zeros/protocol/agent-messages";
import { EventRow } from "../renderers/event-row";
import { CursorTaskCard } from "../renderers/tool-cursor-task";
import {
  EventRowRenderer,
  renderDetail,
} from "../renderers/event-row-renderer";
import { metaForEvent } from "../renderers/event-meta";
import { PenTool } from "lucide-react";
import { ChromeIcon } from "../../../shared/ui/chrome-icon";
import { commandReadActions, displayCommand } from "../renderers/tool-command";
import { isVisibleTranscriptEvent } from "../turn-partition";
import { EventStripe } from "../renderers/event-stripe";
import { SubagentCard } from "../renderers/tool-subagent";
import type { RendererContext } from "../renderers/types";

vi.mock("../renderers/highlighted-code", () => ({
  HighlightedCode: ({ code }: { code: string }) =>
    createElement("pre", {}, code),
  CodeWithGutter: ({ code }: { code: string }) =>
    createElement("pre", {}, code),
}));
vi.mock("../markdown", () => ({
  renderMarkdown: (text: string) => text,
  renderMarkdownSegments: (text: string) => [{ type: "html", html: text }],
  fileRefPath: () => null,
}));
const ctx = {
  attachmentImagesActive: false,
  pendingQuestionToolCallIds: new Set(),
  editBaselines: new Map(),
  subagentChildren: new Map(),
} as RendererContext;
const tool = (overrides: Partial<AgentToolMessage> = {}): AgentToolMessage => ({
  kind: "tool",
  id: "row",
  toolCallId: "call",
  title: "Bash",
  toolKind: "execute",
  status: "completed",
  createdAt: 1,
  updatedAt: 2,
  ...overrides,
});
const row = (value: AgentToolMessage, open = true) =>
  renderToStaticMarkup(
    createElement(EventRow, {
      message: value,
      ctx,
      defaultOpen: open,
      detail: renderDetail(value, ctx),
    }),
  );

describe("tool presentation contract", () => {
  it.each([
    ["max", "Max"], ["xhigh", "Extra High"], ["ultra", "Ultra"],
    ["none", "None"], ["minimal", "Minimal"], ["future-effort", "future-effort"],
  ])("shows native Codex subagent model and %s effort in the existing Agent row", (reasoningEffort, label) => {
    const html = renderToStaticMarkup(createElement(SubagentCard, { ctx, message: tool({
      title: "Agent", toolKind: "subagent", status: "in_progress",
      rawInput: { agentThreadId: "child", agentPath: "/root/research", description: "Research", model: "gpt-6.1-sol", reasoningEffort },
    }) }));
    expect(
      html.match(/Agent · GPT-6\.1 Sol<span data-agent-effort=""[^>]*>([^<]*)<\/span>/)?.[1],
    ).toBe(` ${label}`);
    expect(html).toContain("Research");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-agent-effort=""');
    expect(html).toContain('aria-label="Agent working"');
  });

  it("shows resolved Agent type, model and effort in the shared metadata style", () => {
    const html = renderToStaticMarkup(createElement(SubagentCard, { ctx, message: tool({
      title: "Agent", toolKind: "subagent", rawInput: { description: "Review the diff", model: "inherit", effort: "low" },
      rawOutput: { subagentType: "Explore", resolvedModel: "claude-sonnet-5-5[1m]", effort: "high" },
    }) }));
    expect(html).toContain("Agent · Explore · Sonnet 5.5");
    expect(html).toMatch(/Agent · Explore · Sonnet 5\.5<span[^>]*> High<\/span>/);
    expect(html).toMatch(/data-agent-effort[^>]*class="[^"]*text-fg2[^"]*opacity-80[^>]*> High</);
    expect(html).not.toContain("inherit");
    expect(html).not.toContain(">Low<");
  });

  it("omits missing Agent metadata without inventing separators or effort", () => {
    const html = renderToStaticMarkup(createElement(SubagentCard, { ctx, message: tool({ title: "Agent", toolKind: "subagent", rawInput: { description: "Review the diff" } }) }));
    expect(html).not.toContain("Agent ·");
    expect(html).not.toContain("data-agent-effort");
  });

  it("names an Agent by its task when that is all its input says", () => {
    const html = renderToStaticMarkup(createElement(SubagentCard, { ctx, message: tool({ title: "Agent", toolKind: "subagent", rawInput: { task: "Inspect the repository" } }) }));
    expect(html).toContain("Inspect the repository");
    expect(html).toContain('aria-label="Agent Inspect the repository"');
  });

  it("offers an Agent in its own tab once a child session or child transcript exists", () => {
    const openChild = vi.fn();
    const agent = tool({ title: "Agent", toolKind: "subagent", rawInput: { description: "Review the diff" } });
    const child = tool({ id: "child", toolCallId: "child-call", title: "Read", toolKind: "read", parentToolId: "call" });
    const render = (message: AgentToolMessage, children: AgentToolMessage[], inTab = false) =>
      renderToStaticMarkup(createElement(SubagentCard, { inTab, message, ctx: {
        ...ctx, openChild, subagentChildren: new Map(children.length ? [["call", children]] : []),
      } }));
    // Cloud records carry no native child session, only the child's rows.
    expect(render(agent, [child])).toContain('aria-label="Open in tab"');
    expect(render({ ...agent, childSessionId: "native-child" }, [])).toContain('aria-label="Open in tab"');
    expect(render(agent, [])).not.toContain("Open in tab");
    expect(render(agent, [child], true)).not.toContain("Open in tab");
    expect(renderToStaticMarkup(createElement(SubagentCard, { ctx, message: agent }))).not.toContain("Open in tab");
  });

  it("folds an open Agent from its line, except in its own tab", () => {
    const agent = tool({ title: "Agent", toolKind: "subagent", rawInput: { description: "Review the diff" } });
    const html = renderToStaticMarkup(createElement(SubagentCard, { inTab: true, ctx, message: agent }));
    expect(html).toContain("data-agent-children");
    expect(html).not.toContain("data-agent-rail");
  });

  it("presents Chrome setup with its reason and no result bookkeeping", () => {
    const value = tool({ title: "Chrome setup", toolKind: "other", rawInput: { reason: "Test checkout in your browser" }, rawOutput: {} });
    expect(metaForEvent(value)).toMatchObject({ Icon: ChromeIcon, label: "Chrome setup", target: "Test checkout in your browser", expandable: false });
    const html = renderToStaticMarkup(createElement(EventRowRenderer, { message: value, ctx }));
    expect(html).toContain("lucide-chrome");
    expect(html).toContain("Test checkout in your browser");
    expect(html).not.toContain("aria-expanded");
  });
  it("shows no reason pill when Chrome setup omits its reason", () => {
    const value = tool({ title: "Chrome setup", toolKind: "other", rawInput: {}, rawOutput: { outcome: "no_attempt_yet" } });
    expect(metaForEvent(value).target).toBeUndefined();
    const html = renderToStaticMarkup(createElement(EventRowRenderer, { message: value, ctx }));
    expect(html).toContain("Chrome setup");
    expect(html).not.toContain("data-tool-preview");
    expect(html).not.toContain("no_attempt_yet");
  });
  it.each([
    ["design_document_list", "List"], ["design_document_open", "Inspect"],
    ["design_provenance_read", "Inspect Styles"], ["design_transaction_apply", "Edit"],
    ["design_lint", "Validate"], ["design_capture", "Capture"], ["design_history_undo", "Undo"],
  ])("presents %s as a normal Design tool across native provider envelopes", (name, label) => {
    for (const input of [
      { title: name, rawInput: { server: "design-draft", tool: name, arguments: {} } },
      { title: `mcp__design-draft__${name}`, rawInput: {} },
      { title: `MCP mcp__design-draft__${name}`, rawInput: { toolName: `mcp__design-draft__${name}` } },
      { title: `MCP ${name}`, rawInput: { providerIdentifier: "design-draft", toolName: name } },
    ]) {
      const value = tool({ toolKind: "mcp", ...input, rawOutput: { revision: "recorded" } });
      expect(metaForEvent(value)).toMatchObject({ Icon: PenTool, label, expandable: true });
      expect(row(value)).toContain("recorded");
    }
    expect(metaForEvent(tool({ toolKind: "mcp", title: `mcp__design-draft__${name}`, rawInput: { server: "other", tool: name } })).Icon).not.toBe(PenTool);
  });
  it("presents native Codex waits as coordination without exposing transport ids", () => {
    const waiting = tool({ toolKind: "other", title: "Waiting for agent", status: "in_progress", rawInput: { tool: "wait", senderThreadId: "parent-private-id", receiverThreadIds: ["child-private-id"] } });
    expect(metaForEvent(waiting)).toMatchObject({ label: "Waiting for agent", expandable: false });
    const finished = { ...waiting, status: "completed" as const, rawOutput: { "child-private-id": { status: "completed", message: "Audit complete." } } };
    const html = row(finished);
    expect(html).toContain("Audit complete.");
    expect(html).not.toContain("parent-private-id");
    expect(html).not.toContain("child-private-id");
    expect(html).not.toContain("Background Task");
  });
  it("retains a child failure status beside another child's report in a Codex wait", () => {
    const html = row(tool({ toolKind: "other", title: "Waiting for agents", rawInput: { tool: "wait", receiverThreadIds: ["one", "two"] }, rawOutput: {
      one: { status: "completed", message: "First audit report" }, two: { status: "errored", message: null },
    } }));
    expect(html).toContain("First audit report");
    expect(html).toContain("errored");
  });
  it("keeps unresolved tool rows fully readable inside and outside Agent groups", () => {
    const value = tool({ status: "pending", rawInput: { command: "pnpm test" }, rawOutput: { completionUnreported: true } });
    expect(row(value, false)).not.toContain("opacity-60");
  });

  it("uses the provider's meaningful command description, with Bash as a fallback", () => {
    expect(metaForEvent(tool({ rawInput: { command: "pnpm test", description: "Run the test suite" } })).label).toBe("Run the test suite");
    expect(metaForEvent(tool({ rawInput: { command: "pnpm test", description: "  " } })).label).toBe("Bash");
  });

  it("keeps failed Agent identity and uses one icon slot for disclosure", () => {
    const html = renderToStaticMarkup(createElement(CursorTaskCard, { message: tool({ toolKind: "task", status: "failed", rawInput: { description: "Audit source" } }), ctx }));
    expect(html).toContain('data-agent-icon=""');
    expect(html).toContain("lucide-bot");
    expect(html).not.toContain("lucide-circle-x");
    expect(html).toContain(">Agent<");
    expect(html).toContain("text-red-text");
  });
  it("keeps current streaming narration bright until the next activity", () => {
    // A sub-agent's own narration streams inside its feed (top-level
    // in-between messages sit outside the runs while live).
    const text = {
      kind: "text" as const,
      role: "agent" as const,
      id: "text",
      text: "Inspecting source",
      parentToolId: "agent",
      createdAt: 1,
    };
    const html = (events: Parameters<typeof EventStripe>[0]["events"]) =>
      renderToStaticMarkup(
        createElement(EventStripe, { events, ctx, live: true }),
      );
    expect(html([text])).toContain('data-live-narration="true"');
    expect(html([text, tool()])).not.toContain('data-live-narration="true"');
  });
  it("unwraps native Cursor search matches, files and counts without guessing unseen lines", () => {
    const value = tool({
      toolKind: "search",
      title: "Grep id:",
      rawInput: { pattern: "id:", path: "src" },
      rawOutput: {
        status: "success",
        value: {
          workspaceResults: {
            "/workspace": {
              type: "content",
              output: {
                matches: [
                  { file: "src/a.ts", lineNumber: 8, line: "id: value" },
                  { file: "src/b.ts" },
                ],
                totalMatches: 2,
              },
            },
          },
        },
      },
    });
    const html = row(value);
    expect(html).toContain("src/a.ts:8: id: value");
    expect(html).toContain("src/b.ts");
    expect(html).not.toContain("workspaceResults");
    expect(html).not.toContain("&quot;status&quot;");
  });
  it("retains native search context and readable list commands on failure", () => {
    const search = tool({
      toolKind: "search",
      title: "Grep id",
      rawInput: { pattern: "id" },
      rawOutput: {
        status: "success",
        value: {
          workspaceResults: {
            "/workspace": {
              type: "content",
              output: {
                matches: [
                  {
                    file: "src/a.ts",
                    lineNumber: 2,
                    line: "id: 1",
                    beforeContext: ["before"],
                    afterContext: ["after"],
                  },
                ],
              },
            },
          },
        },
      },
    });
    const html = row(search);
    expect(html).toContain("before");
    expect(html).toContain("after");
    const list = row(
      tool({
        toolKind: "list",
        title: "List",
        status: "failed",
        rawInput: {
          command: "/bin/zsh -lc 'ls -la'",
          commandActions: [{ type: "listFiles" }],
        },
        rawOutput: { exitCode: 1, output: "Permission denied" },
      }),
    );
    expect(list).toContain("ls -la");
    expect(list).not.toContain("commandActions");
    expect(list).not.toContain("/bin/zsh");
  });
  it("keeps an Agent group collapsed when child output arrives", () => {
    const value = tool({
      toolKind: "task",
      rawInput: { prompt: "Inspect the source", description: "Inspect source" },
      rawOutput: "Inspection result",
    });
    const html = renderToStaticMarkup(
      createElement(CursorTaskCard, {
        message: value,
        ctx: {
          ...ctx,
          subagentChildren: new Map([
            [value.toolCallId, [tool({ id: "child", toolCallId: "child" })]],
          ]),
        },
      }),
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain(">Agent<");
    expect(html).not.toContain("data-tool-detail");
    expect(html).not.toContain(">Input<");
  });
  it("withholds incomplete tool previews but always retains terminal failures", () => {
    for (const value of [
      tool({
        status: "in_progress",
        title: "Running shell command",
        rawInput: {},
      }),
      tool({
        status: "in_progress",
        title: "Agent",
        toolKind: "subagent",
        rawInput: {},
      }),
      tool({
        status: "pending",
        title: "Read",
        toolKind: "read",
        rawInput: {},
      }),
    ]) {
      expect(isVisibleTranscriptEvent(value)).toBe(false);
      // However long its input takes, a live call never shows by name alone.
      expect(isVisibleTranscriptEvent({ ...value, createdAt: Date.now() - 60_000 })).toBe(false);
      expect(
        isVisibleTranscriptEvent({
          ...value,
          status: "failed",
          rawOutput: "Connection closed",
        }),
      ).toBe(true);
    }
    expect(
      isVisibleTranscriptEvent(
        tool({ status: "in_progress", rawInput: { command: "pwd" } }),
      ),
    ).toBe(true);
  });
  it("renders thinking as plain text with no elapsed chip or card", () => {
    const value = {
      kind: "text" as const,
      role: "thought" as const,
      id: "thinking",
      text: "Checking the source",
      durationMs: 5000,
      createdAt: 1,
    };
    expect(metaForEvent(value).trailing).toBeUndefined();
    const html = renderToStaticMarkup(
      createElement(EventRow, {
        message: value,
        ctx,
        defaultOpen: true,
        detail: renderDetail(value, ctx),
      }),
    );
    expect(html).toContain("Checking the source");
    expect(html).not.toContain("data-tool-detail");
  });
  it.each(["\n", "\r\n", "\r"])(
    "uses compact thinking paragraphs without provider boundary blanks (%j)",
    (newline) => {
      const nativeText = [
        "", " \t", "First paragraph.", "", " \t", "", "Second paragraph.", "", "",
      ].join(newline);
      const value = {
        kind: "text" as const,
        role: "thought" as const,
        id: "thinking",
        text: nativeText,
        createdAt: 1,
      };
      const html = renderToStaticMarkup(renderDetail(value, ctx));
      expect(html.match(/<p\b/g)).toHaveLength(2);
      expect(html).toContain(">First paragraph.</p>");
      expect(html).toContain(">Second paragraph.</p>");
      expect(value.text).toBe(nativeText);
    },
  );
  it("preserves single thinking line breaks, indentation and literal text", () => {
    const html = renderToStaticMarkup(renderDetail({
      kind: "text",
      role: "thought",
      id: "thinking",
      text: "\n  Inspect <entry>.\n    Keep this indentation.\n",
      createdAt: 1,
    }, ctx));
    expect(html).toContain(">  Inspect &lt;entry&gt;.\n    Keep this indentation.</p>");
  });
  it("does not create empty thinking details for whitespace-only updates", () => {
    expect(renderDetail({
      kind: "text",
      role: "thought",
      id: "thinking",
      text: " \n\t\r\n ",
      createdAt: 1,
    }, ctx)).toBeNull();
  });
  it("uses a stable muted icon while running, and an Error row for failed tools", () => {
    const html = row(
      tool({ status: "in_progress", rawInput: { command: "pwd" } }),
    );
    expect(html).not.toContain('text-fg1" aria-hidden');
    const failed = row(
      tool({ status: "failed", rawOutput: "Permission denied" }),
    );
    expect(failed).toContain(">Error<");
    expect(failed).toContain("bg-red-bg");
  });
  // The narrow-lane layout itself is measured by ui-smoke-tool-presentation.
  it("lets a row's description give way before its name, capping the name only beside a description", () => {
    const name = (html: string) => html.match(/<span[^>]*class="([^"]*text-reading[^"]*)"/)![1]!;
    const command = tool({ rawInput: { command: "git status --short" } });
    const collapsed = row(command, false);
    expect(name(collapsed)).toContain("max-w-[22ch]");
    expect(collapsed.match(/<span data-tool-preview=""[^>]*>/)![0]).toContain("shrink-[9999]");
    expect(name(row(command))).toContain("max-w-[60ch]");
    const file = row(tool({ title: "Read", toolKind: "read", rawInput: { path: "src/a.ts" } }));
    expect(name(file)).toContain("max-w-[22ch]");
    expect(file.match(/<button[^>]*data-file-path[^>]*>/)![0]).toContain("shrink-[9999]");
    expect(file.match(/<button[^>]*data-list-row-disclosure[^>]*>/)![0]).not.toContain("shrink-0");
  });
  it("keeps one bounded detail card and hides a command preview only while expanded", () => {
    const value = tool({
      rawInput: { command: "pnpm check", description: "Check source" },
      rawOutput: { exitCode: 1, output: "Permission denied", durationMs: 50 },
      status: "failed",
    });
    const html = row(value);
    expect(html.match(/data-tool-detail=""/g)).toHaveLength(1);
    expect(html).toContain("max-h-[320px]");
    expect(html).toContain("overflow-auto");
    expect(html).toContain("Permission denied");
    expect(html).not.toContain("data-tool-preview");
    expect(row(value, false)).toContain("data-tool-preview");
    for (const label of [
      ">Input<",
      ">Output<",
      ">Completed<",
      "Exit code:",
      "Duration:",
    ])
      expect(html).not.toContain(label);
    expect(metaForEvent(value).label).toBe("Check source");
  });

  it("keeps file identity visible in an expanded read", () => {
    const html = row(
      tool({
        toolKind: "read",
        rawInput: { file_path: "src/a.ts" },
        content: [
          { type: "content", content: { type: "text", text: "const a = 1;" } },
        ],
      }),
    );
    expect(html).toContain("a.ts");
    expect(html).toContain("const a = 1;");
  });

  it("keeps a normal Cursor Glob compact but makes failures inspectable", () => {
    const value = tool({
      toolKind: "search",
      title: "Glob",
      rawInput: { globPattern: "**/*.ts", targetDirectory: "src" },
      content: [
        { type: "content", content: { type: "text", text: "src/a.ts" } },
      ],
    });
    expect(metaForEvent(value)).toMatchObject({
      label: "Glob",
      target: "**/*.ts",
      expandable: false,
    });
    expect(row(value)).not.toContain("aria-expanded");
    expect(
      row({
        ...value,
        status: "failed",
        rawOutput: "Permission denied",
        content: [],
      }),
    ).toContain("Permission denied");
  });

  it("does not call an unknown tool's description 'other'", () => {
    expect(
      metaForEvent(tool({ toolKind: "other", title: "Tool" })).target,
    ).toBeUndefined();
  });

  it.each(["cancelled", "declined", "interrupted"])(
    "preserves the native %s explanation without diagnostic badges",
    (status) => {
      const html = row(
        tool({
          status: "failed",
          rawInput: { command: "check" },
          rawOutput: { status, exitCode: null, output: "" },
        }),
      );
      expect(html).toContain(`The tool was ${status}.`);
      expect(html).not.toContain("without an explanation");
    },
  );

  it("names the exit code of a failed command that printed nothing", () => {
    const html = row(tool({
      status: "failed",
      rawInput: { command: "test -f nope" },
      rawOutput: { exitCode: 1, output: "" },
    }));
    expect(html).toContain("Exited with code 1. No output.");
    expect(html).not.toContain("without an explanation");
    expect(row(tool({ status: "failed", rawInput: { command: "x" }, rawOutput: { exitCode: null, output: "" } })))
      .toContain("The tool failed without an explanation.");
  });

  it("does not render a successful read's native metadata envelope as source code", () => {
    const value = tool({
      toolKind: "read",
      rawInput: { path: "empty.ts" },
      rawOutput: {
        status: "success",
        value: { content: "", totalLines: 0, fileSize: 0 },
      },
    });
    const html = row(value);
    expect(metaForEvent(value).label).toBe("Read 0 lines");
    expect(html).not.toContain("totalLines");
    expect(html).not.toContain("fileSize");
    expect(html).toContain("No lines returned.");
  });

  it("labels native batched reads with an explicit shared total, not per-file counts", () => {
    const value = tool({
      rawInput: {
        command: "cat a.ts b.ts",
        commandActions: [
          { type: "read", path: "a.ts", command: "cat a.ts", name: "a.ts" },
          { type: "read", path: "b.ts", command: "cat b.ts", name: "b.ts" },
        ],
      },
      rawOutput: { output: "shared result", exitCode: 0 },
    });
    expect(commandReadActions(value)).toHaveLength(2);
    const html = renderToStaticMarkup(
      createElement(EventRowRenderer, { message: value, ctx }),
    );
    expect(html).toContain("a.ts");
    expect(html).toContain("b.ts");
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
    expect(html.match(/>Read 1 line total</g)).toHaveLength(2);
    expect(commandReadActions({ ...value, status: "failed" })).toEqual(
      commandReadActions(value),
    );
  });
});

describe("display-only shell commands", () => {
  it.each([
    ["/bin/zsh -lc 'cat package.json'", "cat package.json"],
    ['bash -l -c "printf \\"hello\\""', 'printf "hello"'],
    ["/bin/bash -c 'printf '\\''quoted'\\'''", "printf 'quoted'"],
    ["/bin/sh -c 'echo a\necho b'", "echo a\necho b"],
    ["echo $(whoami)", "echo $(whoami)"],
    ["env KEY=value bash -c 'echo ok'", "env KEY=value bash -c 'echo ok'"],
    ["bash -c 'echo $0' extra-argument", "bash -c 'echo $0' extra-argument"],
    ['bash -c "echo $VAR"', 'bash -c "echo $VAR"'],
    ["bash -c 'unterminated", "bash -c 'unterminated"],
  ])(
    "unwraps only a complete literal shell wrapper: %s",
    (command, expected) => {
      expect(displayCommand({ command })).toBe(expected);
    },
  );
  it("uses argv's literal command without executing substitutions", () => {
    expect(
      displayCommand({ command: ["/bin/zsh", "-lc", "echo $(whoami)"] }),
    ).toBe("echo $(whoami)");
  });
  it("leaves mixed command actions as one execution", () => {
    expect(
      commandReadActions(
        tool({
          rawInput: {
            commandActions: [
              { type: "read", path: "a" },
              { type: "unknown", command: "rm a" },
            ],
          },
        }),
      ),
    ).toEqual([]);
  });
});
