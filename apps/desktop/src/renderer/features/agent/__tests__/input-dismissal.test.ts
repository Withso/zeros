// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { QuestionRecordCard } from "../renderers/question-card";
import { ExitPlanModeCard } from "../renderers/tool-exit-plan-mode";
import { SubagentCard } from "../renderers/tool-subagent";
import { resolveRenderer } from "../renderers/registry";
import type { RendererContext } from "../renderers/types";
import type { AgentToolMessage } from "../use-agent-session";

vi.mock("../turn-disclosures", () => ({ useTurnDisclosure: () => [true, () => {}] }));
vi.mock("../local-links/text", async (original) => ({
  ...await original<object>(),
  LocalLinkHtml: ({ html, workspaceCwd, workspaceActive }: { html: string; workspaceCwd?: string; workspaceActive?: boolean }) =>
    createElement("div", { "data-workspace": workspaceCwd, "data-active": String(workspaceActive), dangerouslySetInnerHTML: { __html: html } }),
}));
const ctx = { pendingQuestionToolCallIds: new Set<string>(), subagentChildren: new Map() } as unknown as RendererContext;
const message = { id: "input", kind: "tool", toolCallId: "input", status: "failed", createdAt: 1, updatedAt: 2 } as AgentToolMessage;

it.each([
  [ExitPlanModeCard, { ...message, title: "ExitPlanMode", toolKind: "switch_mode", rawInput: { plan: "Plan the update" } }],
  [SubagentCard, { ...message, title: "Task", toolKind: "subagent", rawInput: { prompt: "Read this file" },
    content: [{ type: "content", content: { type: "text", text: "Task completed" } }] }],
] as const)("passes the owning workspace and inactive state to transcript links", (Component, tool) => {
  const html = renderToStaticMarkup(createElement(Component, {
    ctx: { ...ctx, attachmentCwd: "cloud://org/workspace", attachmentImagesActive: false },
    message: tool as AgentToolMessage,
  }));
  expect(html).toContain('data-workspace="cloud://org/workspace" data-active="false"');
});

it("renders a stored Cursor createPlan as a numbered plan without approval state", () => {
  const plan = { ...message, title: "Creating plan", toolKind: "other", status: "completed",
    rawInput: { plan: "1. Reproduce sign-in\n2. Run the auth suite" } } as const;
  const { Component } = resolveRenderer(plan);
  const html = renderToStaticMarkup(createElement(Component, { ctx, message: plan }));
  expect(html).toContain("Plan created");
  expect(html).toMatch(/<ol>[\s\S]*<li>Reproduce sign-in<\/li>[\s\S]*<li>Run the auth suite<\/li>/);
  expect(html).not.toMatch(/Plan approved|Awaiting review/);
});

it("shows the saved timeout reason beside the unanswered question in its existing details", () => {
  const html = renderToStaticMarkup(createElement(QuestionRecordCard, { ctx, message: { ...message,
    title: "User input", toolKind: "question", rawInput: { questions: [{ question: "Which route?", options: [] }] },
    rawOutput: { zerosQuestion: { outcome: "skipped", summary: "dismissed after 15 minutes without an answer" } },
  } }));
  expect(html).toContain("Which route?");
  expect(html).toContain("dismissed after 15 minutes without an answer");
  expect(html).not.toContain("Answered");
});

it("shows a workspace-stop dismissal with the plan without calling it approved", () => {
  const html = renderToStaticMarkup(createElement(ExitPlanModeCard, { ctx, message: { ...message,
    title: "ExitPlanMode", toolKind: "switch_mode", rawInput: { plan: "Add the change" },
    rawOutput: { zerosInputDismissal: "dismissed when the workspace stopped" },
  } }));
  expect(html).toContain("Add the change");
  expect(html).toContain("dismissed when the workspace stopped");
  expect(html).not.toContain("Plan approved");
});
