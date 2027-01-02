import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { readEnding, type EndingFacts } from "../ending-state";
import { hasPlace } from "../failure-words";

const at = Date.UTC(2027, 0, 2);
const error = (message: string, kind = "transport-closed", more: object = {}): AgentMessage =>
  ({ id: "e1", kind: "error_notice", severity: "error", recoverable: false, message, turnFailure: { turnId: "u1", kind }, createdAt: at, ...more }) as AgentMessage;
const said = (text: string): AgentMessage => ({ id: "a1", kind: "text", role: "agent", text, createdAt: at }) as AgentMessage;
const end = (facts: Partial<EndingFacts>, agent = "claude") => {
  const ending = readEnding({ turnId: "u1", folder: "/work", events: [], turn: null, last: true, live: false, failure: null, signIn: null, ...facts }, agent);
  const words = ending?.words({ agent, name: "Claude", compacts: true });
  return words ? { ...ending, title: words.title, place: hasPlace(words) ? words.place : "line", main: hasPlace(words) ? words.main?.label : undefined } : null;
};

describe("how an answer ended", () => {
  it("says nothing while it works, when Zeros sends it again, and after a good end", () => {
    expect(end({ live: true, events: [error("fetch failed")] })).toBeNull();
    expect(end({ retrying: true, events: [error("fetch failed")] })).toBeNull();
    expect(end({ turn: { status: "completed", stopReason: "end_turn" } })).toBeNull();
  });
  it("says who stopped it", () => {
    expect(end({ turn: { status: "cancelled", stopReason: "cancelled" } })).toMatchObject({ title: "Stopped", place: "line" });
    expect(end({ folder: "cloud", turn: { status: "cancelled", stopReason: "cancelled", stopCause: "idle_stop" } })).toMatchObject({ title: "Workspace went to sleep", place: "line" });
  });
  it("gives the last one a way on, and says why it failed", () => {
    expect(end({ events: [error("Claude network failure: fetch failed")] })).toMatchObject({ title: "Connection lost", place: "box", main: "Try again" });
    expect(end({ turn: { status: "completed", stopReason: "max_tokens" } })).toMatchObject({ title: "Answer cut off", stop: "max_tokens", main: "Continue" });
    expect(end({ turn: { status: "completed", stopReason: "budget_exhausted" } })).toMatchObject({ title: "Budget used up", stop: "budget_exhausted", main: "Continue" });
    expect(end({ turn: { status: "completed", stopReason: "prompt_too_long" } })).toMatchObject({ title: "Chat too long", main: "Compact and go on" });
    expect(end({ turn: { status: "failed", stopReason: null } })).toMatchObject({ title: "Claude couldn’t finish", place: "card" });
  });
  it("names the limit in the agent's own words", () => {
    expect(end({ events: [said("You've hit your weekly limit · resets Friday")], turn: { status: "completed", stopReason: "blocking_limit" } })).toMatchObject({ title: "Weekly limit reached" });
  });
  it("keeps the chat's own failure to the last answer", () => {
    const failure = { kind: "transport-closed", message: "fetch failed", stage: "prompt" } as never;
    expect(end({ failure })).toMatchObject({ title: "Connection lost" });
    expect(end({ failure, last: false })).toBeNull();
    expect(end({ failure, last: false, durablePrompt: true })).toMatchObject({ title: "Connection lost" });
  });
  it("goes once they signed in and it answered", () => {
    const events = [error("Not signed in.", "auth-required")];
    expect(end({ events, signIn: "sign-in" })).toMatchObject({ title: "Sign in to Claude" });
    expect(end({ events, last: false, signIn: "stopped" })).toMatchObject({ title: "Sign in to Claude" });
    expect(end({ events, last: false, signIn: "signed-in" })).toBeNull();
    // An older chat knows only that its message waited.
    expect(end({ signIn: "sign-in" })).toMatchObject({ title: "Sign in to Claude" });
  });
  it("says nothing when the same answer went on after its failure", () => {
    expect(end({ events: [error("fetch failed"), said("Here it is.")], turn: { status: "failed", stopReason: null } })).toBeNull();
  });
  it("says which command ran without a word", () => {
    const ran = { id: "notice-opencode-command-completed-u1", turnId: "u1", kind: "error_notice", severity: "warning", recoverable: true, display: "quiet", code: "opencode-command-completed", message: "OpenCode ran /init. This version does not stream its output.", createdAt: at } as AgentMessage;
    expect(end({ events: [ran] }, "opencode")).toMatchObject({ title: "Ran /init", place: "line" });
    expect(end({ events: [ran] }, "claude")).toBeNull();
  });
});
