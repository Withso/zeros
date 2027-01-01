import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ invoke: vi.fn(async (_command: string, _args?: unknown): Promise<unknown> => true) }));
vi.mock("../../../platform/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../platform/runtime")>()),
  nativeInvoke: fixture.invoke,
}));

import {
  drainBrowserConfirmations,
  publishBrowserConfirmation,
  respondToBrowserConfirmation,
  type BrowserConfirmationEvent,
} from "../browser-confirmation-store";

const question: BrowserConfirmationEvent = {
  id: "confirmation-1", browserSessionId: "browser-a", workspaceId: "workspace-1", conversationId: "chat-1",
  category: "download", origin: "http://localhost:3000", url: "http://localhost:3000/orders",
  label: "Download “a.csv” from http://localhost:3000", createdAt: 1,
};
const changed = { ...question, label: "Download “a.csv” and 1 more file from http://localhost:3000" };
const allow = { outcome: { outcome: "selected", optionId: "allow-once" } } as const;

beforeEach(() => {
  drainBrowserConfirmations();
  fixture.invoke.mockReset().mockResolvedValue(true);
});

describe("an answer in the chat", () => {
  it("says which words it is for", async () => {
    publishBrowserConfirmation(question);
    await respondToBrowserConfirmation(question, allow);
    expect(fixture.invoke).toHaveBeenCalledExactlyOnceWith("browser_confirmation_respond", {
      confirmationId: "confirmation-1", decision: "allow-once", label: question.label,
    });
    expect(drainBrowserConfirmations()).toEqual([]);
  });

  it("leaves the question when it changed meanwhile", async () => {
    publishBrowserConfirmation(question);
    fixture.invoke.mockImplementation(async () => { publishBrowserConfirmation(changed); return false; });
    await respondToBrowserConfirmation(question, allow);
    expect(drainBrowserConfirmations()).toEqual([changed]);
  });

  it("removes a question that main no longer knows", async () => {
    publishBrowserConfirmation(question);
    fixture.invoke.mockResolvedValue(false);
    await respondToBrowserConfirmation(question, allow);
    expect(drainBrowserConfirmations()).toEqual([]);
  });
});
