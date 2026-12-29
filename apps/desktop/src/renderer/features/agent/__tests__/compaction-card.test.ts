// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyUpdate, type AgentMessage, type AgentToolMessage } from "@zeros/protocol/agent-messages";
import type { SessionNotification } from "@zeros/protocol/agent-events";
import { claudeCompactionContent, CLAUDE_COMPACTION_ID_PREFIX, CLAUDE_COMPACTION_SUMMARY_LIMIT } from "@zeros/protocol/claude-compaction";

import { toast } from "../../../shared/ui/primitives/elements";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import { fromPersistedMessage } from "../agent-history-client";
import { CompactionRecordCard } from "../renderers/compaction-card";
import type { RendererContext } from "../renderers/types";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let host: HTMLDivElement | null = null;
let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  host = root = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const SUMMARY = "1. **Goal**: ship the panel\n2. Next: `pnpm test`";
const content = claudeCompactionContent(`<analysis>scratch</analysis>\n<summary>\n${SUMMARY}\n</summary>`);
const id = `${CLAUDE_COMPACTION_ID_PREFIX}1`;
const row = (overrides: Partial<AgentToolMessage> = {}): AgentToolMessage => ({
  kind: "tool", id: `tool-${id}`, toolCallId: id, title: "Context compacted", toolKind: "compaction", status: "completed",
  rawInput: { trigger: "auto", preTokens: 168_000 }, createdAt: 1, updatedAt: 2, ...overrides,
});
const saved = (source: "local" | "cloud") =>
  fromPersistedMessage({ msgId: `tool-${id}`, kind: "tool", createdAt: 1, payload: JSON.stringify(row({ content })) }, source);
const mount = async (message: AgentToolMessage) => {
  if (!root) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  }
  await act(async () => root!.render(createElement(TooltipProvider, null,
    createElement(CompactionRecordCard, { message, ctx: { isStreaming: true, lastMessageId: message.id, attachmentCwd: "/repo" } as RendererContext }))));
};
const toggle = () => host!.querySelector<HTMLElement>("[aria-expanded]")!;
const press = (element: Element) => act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const detail = () => host!.querySelector("[data-tool-detail]");

describe("what the agent kept after compacting", () => {
  it.each([
    ["finished", row({ content }), row()],
    ["loaded from Local history", saved("local"), row()],
    ["loaded from Cloud history", saved("cloud"), row()],
  ])("stays out of a %s row until the person opens it", async (_name, message, without) => {
    expect(message).toMatchObject({ kind: "tool", content });
    await mount(message as AgentToolMessage);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(detail()).toBeNull();
    const collapsed = host!.textContent;
    expect(collapsed).toBe("Context compactedDone");
    await mount(without);
    expect(host!.textContent).toBe(collapsed);
  });

  it("stays closed through a live compaction, and opens and closes on a click", async () => {
    const steps = [
      { sessionUpdate: "tool_call", toolCallId: id, title: "Compacting context", kind: "compaction", status: "in_progress", rawInput: { trigger: "auto" } },
      { sessionUpdate: "tool_call_update", toolCallId: id, title: "Context compacted", status: "completed" },
      { sessionUpdate: "tool_call_update", toolCallId: id, content },
      { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed", rawInput: { trigger: "auto", preTokens: 168_000 } },
    ] as SessionNotification["update"][];
    let messages: AgentMessage[] = [];
    for (const update of steps) {
      messages = applyUpdate(messages, { sessionId: "s", update });
      await mount(messages[0] as AgentToolMessage);
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      expect(detail()).toBeNull();
      expect(host!.textContent).not.toContain("ship the panel");
    }
    await press(toggle());
    expect(detail()!.textContent).toContain("ship the panel");
    await press(toggle());
    expect(host!.textContent).toBe("Context compactedDone");
  });

  it("shows the facts, the label and the summary as sanitized Markdown, and copies its text", async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("isSecureContext", true);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const unsafe = `${SUMMARY}\n\n<script>alert(1)</script><img src="https://example.com/pixel.png">\n\n![x](https://example.com/pixel.png)`;
    await mount(row({ content: [{ type: "content", content: { type: "text", text: unsafe } }] }));
    await press(toggle());
    expect(detail()!.textContent).toMatch(/^Trigger: autoContext before: 168k tokensWhat Claude kept\s*Goal: ship the panel/);
    expect(detail()!.querySelector("ol strong")?.textContent).toBe("Goal");
    expect(detail()!.querySelector("script, img")).toBeNull();
    await press(detail()!.querySelector('[aria-label="Copy summary"]')!);
    expect(writeText).toHaveBeenCalledWith(unsafe);
    expect(detail()!.querySelector('[aria-label="Copied"]')).not.toBeNull();
  });

  it("says so when the summary can't be copied", async () => {
    const error = vi.spyOn(toast, "error").mockReturnValue("");
    vi.stubGlobal("isSecureContext", true);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => { throw new Error("blocked"); }) } });
    await mount(row({ content }));
    await press(toggle());
    await press(detail()!.querySelector('[aria-label="Copy summary"]')!);
    expect(error).toHaveBeenCalledWith("Couldn’t copy the summary");
    expect(detail()!.querySelector('[aria-label="Copied"]')).toBeNull();
  });

  it("ends a summary that was cut with a note, also after an open code fence", async () => {
    await mount(row({ content: claudeCompactionContent(`<summary>\`\`\`\n${"a".repeat(CLAUDE_COMPACTION_SUMMARY_LIMIT)}</summary>`) }));
    await press(toggle());
    const note = [...detail()!.querySelectorAll("p")].at(-1)!;
    expect(note.textContent).toBe("The rest of this summary is too long to show here.");
    expect(note.closest("pre")).toBeNull();
  });

  it.each([
    ["no summary", row(), "Trigger: autoContext before: 168k tokens"],
    ["an empty summary", row({ content: [] }), "Trigger: autoContext before: 168k tokens"],
    ["a failed compaction", row({ status: "failed", content, rawOutput: { error: "Not enough messages to compact." } }), "Not enough messages to compact."],
    ["Cursor's trimmed transcript", row({ toolCallId: "turn-compaction-0", rawInput: { trigger: "auto" }, rawOutput: { fallback: true },
      content: [{ type: "content", content: { type: "text", text: "Cursor saved a trimmed transcript because it could not generate a summary." } }] }),
    "Trigger: autoCursor saved a trimmed transcript because it could not generate a summary."],
  ])("keeps today's detail for %s", async (_name, message, expected) => {
    await mount(message);
    await press(toggle());
    expect(detail()!.textContent).toBe(expected);
  });

  it("names the agent only when the row is Claude's", async () => {
    const native = JSON.stringify(["compaction", "1"]);
    await mount(row({ toolCallId: native, content }));
    await press(toggle());
    expect(detail()!.textContent).toMatch(/^Trigger: autoContext before: 168k tokensWhat the agent kept/);
    // Text alone keeps the generic detail.
    await mount(row({ toolCallId: native, rawInput: undefined, content }));
    expect(detail()!.textContent).toContain("ship the panel");
    expect(detail()!.textContent).not.toContain("kept");
    // Another computer's copy of Claude's row has no trigger or size.
    await mount(row({ rawInput: undefined, content }));
    expect(detail()!.textContent).toMatch(/^What Claude kept\s*Goal: ship the panel/);
  });
});
