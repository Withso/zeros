// @vitest-environment jsdom
// While a chat's computer can't be reached, nothing in its running turn may turn, count or say that it works.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import { TurnEventList } from "../turn-event-list";
import type { RendererContext } from "../renderers";
import type { AgentMessage } from "../use-agent-session";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));

Element.prototype.animate ??= () => ({ cancel() {}, finish() {}, addEventListener() {}, finished: Promise.resolve() }) as unknown as Animation;

const started = Date.now() - 90_000;
const call = (id: string, toolKind: string, title: string, rawInput: unknown, status = "in_progress") => ({
  id, kind: "tool", toolCallId: id, toolKind, title, status, rawInput, createdAt: started, updatedAt: started + 48_000,
});
const said = { id: "said", kind: "text", role: "agent", text: "I split the work.", createdAt: started };
const tests = call("tests", "execute", "Bash", { command: "npm test", description: "Run the tests" });
const helper = call("helper", "subagent", "Agent", { description: "Review the diff", prompt: "Look at it" });

/** The running turn of a chat, in the order: connected, offline, connected again. */
function turn(...events: unknown[]) {
  const parent = document.body.appendChild(document.createElement("div")), root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  return (offline: boolean) => {
    act(() => root.render(createElement(TurnEventList, {
      events: events as AgentMessage[], isActive: true, isStreaming: true,
      ctx: {
        isStreaming: true, lastMessageId: (events.at(-1) as AgentMessage).id, activeTurnStartedAt: started, editBaselines: new Map(), respondToQuestion() {}, pendingPermission: null,
        pendingQuestionToolCallIds: new Set(), respondToPermission() {}, retrySafetyReview: async () => {}, recordPolicy() {}, chatId: "chat",
        setMode: null, subagentChildren: new Map(), editAndResubmit() {}, offline,
      } as unknown as RendererContext,
    })));
    return {
      text: parent.textContent ?? "",
      working: [...parent.querySelectorAll("[aria-label]:not(button)")].map(at => at.getAttribute("aria-label")!).filter(label => /^(Agent working|Working|Compacting$|Creating plan$|Reconnecting agent$)/.test(label)),
    };
  };
}

it.each([
  ["a command", [said, tests], ["I split the work.", "Run the tests"]],
  ["several steps", [said, call("read", "read", "Read", { path: "a.ts" }, "completed"), tests], ["I split the work.", "Worked for 48s"]],
  ["another agent", [said, helper], ["I split the work.", "Review the diff"]],
  ["several agents", [said, helper, { ...helper, id: "second", toolCallId: "second" }], ["I split the work.", "Worked for 48s"]],
  ["a shorter context", [call("shorter", "compaction", "Compacting", {})], ["Compacting.."]],
  ["a plan being written", [said, call("plan", "other", "Creating plan", { plan: "Do it" })], ["I split the work.", "Creating plan"]],
])("says that nothing works while the computer is offline: %s", (_name, events, kept) => {
  const show = turn(...events);
  const before = show(false);
  expect(before.working).toContain("Agent working");
  const offline = show(true);
  expect(offline.working).toEqual([]);
  expect(offline.text).not.toContain("Working for");
  for (const text of kept) expect(offline.text).toContain(text);
  expect(show(false).working).toEqual(before.working);
});

it("turns no icon for a retry of the agent while its computer is offline", () => {
  vi.useFakeTimers({ now: Date.now() });
  onTestFinished(() => { vi.useRealTimers(); });
  const show = turn(said, { id: "retry", kind: "error_notice", code: "api_retry", severity: "warning", recoverable: true, message: "Temporary connection problem", createdAt: started });
  show(false);
  act(() => { vi.advanceTimersByTime(4_000); });
  expect(show(false).working).toContain("Reconnecting agent");
  const offline = show(true);
  expect(offline.working).toEqual([]);
  expect(offline.text).toContain("I split the work.");
  expect(show(false).working).toContain("Reconnecting agent");
});
