import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { readEnding, type EndingFacts } from "../ending-state";
import { hasPlace } from "../failure-words";
import { HOST_ENDS } from "../host-notes";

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
  it("says what another computer wrote below its answer, also when it was stopped there", () => {
    const note = (text: string) => ({ id: "h1", kind: "text", role: "system", hostNotice: true, text, createdAt: at }) as never;
    const there = (text: string, turn: EndingFacts["turn"] = { status: "failed", stopReason: null }) => end({ events: [said("I looked."), note(text)], turn });
    expect(there(HOST_ENDS.silent, { status: "cancelled", stopReason: "cancelled" })).toMatchObject({ title: "No answer for an hour", place: "box", main: "Try again" });
    expect(there(HOST_ENDS.length)).toMatchObject({ title: "Answer cut off", main: "Continue" });
    expect(there(HOST_ENDS.limit)).toMatchObject({ title: "Usage limit reached", main: "Try again" });
    expect(there(HOST_ENDS.full)).toMatchObject({ title: "Chat too long" });
    expect(there(HOST_ENDS.flood)).toMatchObject({ title: "Stopped, too much at once", main: "Continue" });
    expect(there(HOST_ENDS.secret)).toMatchObject({ title: "Stopped to protect a key", main: "Continue" });
    expect(there(HOST_ENDS.failed)).toMatchObject({ title: "Claude couldn’t finish", place: "card" });
    expect(there("Claude stopped before it finished (code 1).")).toMatchObject({ title: "Claude stopped", main: "Try again" });
    expect(there("You've hit your weekly limit · resets Friday. Too many requests.")).toMatchObject({ title: "Weekly limit reached" });
    expect(there("The bridge is closed today.")).toMatchObject({ title: "Claude couldn’t finish", place: "card" });
  });
  it("says that Codex waits for a word, and not once it went on", () => {
    const stop = (code: string) => ({ id: "r1", kind: "error_notice", severity: "warning", recoverable: true, code, message: "x", createdAt: at }) as AgentMessage;
    for (const turn of [{ status: "completed", stopReason: "refusal" }, { status: "cancelled", stopReason: "cancelled" }] as EndingFacts["turn"][]) {
      expect(end({ events: [said("I looked."), stop("review_refusals")], turn }, "codex")).toMatchObject({ title: "Steps refused", place: "box", main: undefined });
      expect(end({ events: [stop("command_folder_hidden")], turn }, "codex")).toMatchObject({ title: "Folder not allowed", place: "box" });
    }
    expect(end({ events: [stop("review_refusals"), said("I went on.")], turn: { status: "completed", stopReason: "end_turn" } }, "codex")).toBeNull();
  });
});
