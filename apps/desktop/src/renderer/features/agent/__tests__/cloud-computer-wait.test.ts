// A cloud message the running workspace has not begun: the live line says it waits on the cloud computer once the wait
// is long, instead of a working timer.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("dompurify", () => ({
  default: { addHook: vi.fn(), sanitize: (value: string) => value },
}));

import { TurnEventList } from "../turn-event-list";
import { CLOUD_COMPUTER_WAIT_MS } from "../cloud-prompt-presentation";
import type { RendererContext } from "../renderers";

const ctx = {
  isStreaming: true, lastMessageId: null, activeTurnStartedAt: 1, editBaselines: new Map(), respondToQuestion: () => {},
  pendingPermission: null, pendingQuestionToolCallIds: new Set(), respondToPermission: () => {}, retrySafetyReview: async () => {},
  recordPolicy: () => {}, chatId: null, setMode: null, subagentChildren: new Map(), editAndResubmit: () => {},
} as unknown as RendererContext;

const line = (cloudWaitingSince?: number, surfaceActive = true) => renderToStaticMarkup(createElement(TurnEventList, {
  events: [], isActive: true, isStreaming: true, activityStartedAt: cloudWaitingSince ?? Date.now(), ctx, cloudWaitingSince, surfaceActive,
}));

it("names the wait for the cloud computer only after the threshold, and announces it instead of the agent working", () => {
  const long = line(Date.now() - CLOUD_COMPUTER_WAIT_MS - 1_000);
  expect(long).toContain("Waiting for cloud computer");
  expect(long).toContain('aria-label="Waiting for cloud computer"');
  expect(long).not.toContain("Agent working");
  const short = line(Date.now() - 1_000);
  expect(short).not.toContain("Waiting for cloud computer");
  expect(short).toContain("Agent working");
  expect(line(undefined)).not.toContain("Waiting for cloud computer");
});
