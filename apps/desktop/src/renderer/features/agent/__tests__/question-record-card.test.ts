import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { QuestionRecordCard } from "../renderers/question-card";
import type { RendererContext } from "../renderers/types";
import type { AgentToolMessage } from "../use-agent-session";

const ctx = {
  pendingQuestionToolCallIds: new Set<string>(),
} as unknown as RendererContext;

describe("answered question transcript record", () => {
  it("shows the Answered chip without a redundant success icon", () => {
    const message = {
      id: "question-a",
      kind: "tool",
      toolCallId: "question-a",
      title: "MCP input requested",
      toolKind: "question",
      status: "completed",
      rawInput: {
        questions: [{ question: "Allow access?", options: ["Allow"] }],
      },
      rawOutput: {
        zerosQuestion: {
          outcome: "answered",
          summary: "Allow",
          answers: [{ prompt: "Allow access?", value: "Allow" }],
        },
      },
      createdAt: 1,
      updatedAt: 2,
    } as AgentToolMessage;

    const html = renderToStaticMarkup(
      createElement(QuestionRecordCard as never, { message, ctx }),
    );

    expect(html).toContain("Answered");
    expect(html).not.toContain("lucide-circle-check");
  });

  it.each([
    [{ outcome: "skipped" }, "Skipped"],
    // As a cloud computer saves it, with its reason.
    [{ outcome: "skipped", stopped: true, summary: "dismissed when the turn stopped" }, "Stopped"],
  ])("tells a question that was skipped from one where the agent was stopped (%o)", (zerosQuestion, chip) => {
    const message = {
      id: "question-a", kind: "tool", toolCallId: "question-a", title: "AskUserQuestion", toolKind: "question", status: "completed",
      rawInput: { questions: [{ question: "Which one?", options: ["A"] }] }, rawOutput: { zerosQuestion }, createdAt: 1, updatedAt: 2,
    } as unknown as AgentToolMessage;
    const html = renderToStaticMarkup(createElement(QuestionRecordCard as never, { message, ctx }));
    expect(["Skipped", "Stopped"].filter(word => html.includes(word))).toEqual([chip]);
  });
});
