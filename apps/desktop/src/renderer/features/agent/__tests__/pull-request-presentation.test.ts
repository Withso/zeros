import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { GitPullRequest } from "lucide-react";
import { expect, it } from "vitest";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { metaForEvent } from "../renderers/event-meta";
import { EventRowRenderer } from "../renderers/event-row-renderer";
import { eventShowsFailure } from "../renderers/tool-failure";
import { summaryIcons } from "../renderers/tool-summary";
import { TooltipProvider } from "../../../shared/ui/primitives";

const URL = "https://github.com/owner/web/pull/3", OPENED = `Opened pull request #3: ${URL}`;
/** As another computer sends it: a title, a kind and text, never the call itself. */
const tool = (title: string, status: AgentToolMessage["status"], text?: string, change: object = {}) =>
  ({ kind: "tool", id: "t", toolCallId: "t", nativeToolCallId: "t", title, toolKind: "mcp", status, createdAt: 1, updatedAt: 2,
    content: text ? [{ type: "content", content: { type: "text", text } }] : [], ...change }) as unknown as AgentMessage;
const row = (message: AgentMessage) => renderToStaticMarkup(createElement(TooltipProvider, { children: createElement(EventRowRenderer as never, { message, ctx: { editBaselines: new Map() } }) }));
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

it.each([["Claude and Antigravity", "mcp__zeros__open_pull_request", "mcp"], ["Codex", "zeros:open_pull_request", "mcp"], ["Cursor", "MCP open_pull_request", "mcp"], ["OpenCode", "zeros_open_pull_request", "other"]])(
  "names the pull request %s asked for, and links it once it is there", (_agent, title, toolKind) => {
    const asked = (...rest: [AgentToolMessage["status"], string?]) => tool(title, rest[0], rest[1], { toolKind });
    expect(text(row(asked("in_progress")))).toBe("Open pull request");
    const opened = row(asked("completed", OPENED));
    expect(text(opened)).toBe("Opened pull request #3");
    expect(opened).toContain(`href="${URL}"`);
    expect(row(asked("completed", `Pushed. This branch already has pull request #3, which now has these commits: ${URL}\nLeft out: .env.`))).toContain(`href="${URL}"`);
    expect(text(row(asked("completed", `Pushed. This branch already has pull request #3, which now has these commits: ${URL}`)))).toBe("Updated pull request #3");
    // The person's no isn't an error, and its row says the rest when opened.
    const declined = asked("failed", "The person said no. Nothing was committed or pushed. Ask them what to change.");
    expect(text(row(declined))).toBe("Pull request not opened");
    expect(eventShowsFailure(declined)).toBe(false);
    expect(summaryIcons([asked("completed", OPENED)])).toEqual([GitPullRequest]);
  });

it("links nothing but a pull request on GitHub with the number it names", () => {
  for (const said of ["Opened pull request #3: https://github.com.example/owner/web/pull/3", "Opened pull request #3: https://github.com/owner/web/pull/4", "Opened pull request #3: javascript:alert(1)", "done"]) {
    const html = row(tool("mcp__zeros__open_pull_request", "completed", said));
    expect(text(html)).toBe("Open pull request");
    expect(html).not.toContain("href");
  }
});

it("leaves a person's own server of that name as it is", () => {
  const own = metaForEvent(tool("mcp__zeros__open_pull_request", "completed", OPENED, { rawInput: { title: "Mine" } }));
  expect(own.label).not.toBe("Opened pull request");
  expect(metaForEvent(tool("mcp__other__open_pull_request", "completed", OPENED)).label).not.toBe("Opened pull request");
});
