import { describe, expect, it } from "vitest";
import {
  AuthPromptRecovery,
  authenticationTurn,
  authenticationTurnOutput,
  authenticationFailureMessage,
  authenticationTurnState,
  lastUserPrompt,
  pendingAuthenticationPrompts,
} from "../auth-prompt-recovery";
import type { AgentMessage, AgentTextMessage } from "../use-agent-session";

describe("authentication recovery", () => {
  it("renders a persisted organization refusal once, while retaining child notices and real work", () => {
    const message = "Your organization's Claude settings were refused for this sign-in. Sign in again or ask your administrator.";
    const terminal = { id: "terminal", kind: "error_notice", code: "org_config_refused", message: "Native settings rejection",
      severity: "error", recoverable: false, turnFailure: { turnId: "u", kind: "auth-required" }, createdAt: 2 } as AgentMessage;
    const child = { ...terminal, id: "child", parentToolId: "agent" } as AgentMessage;
    const work = { id: "work", kind: "tool", toolCallId: "work", toolKind: "read" } as AgentMessage;
    const events = JSON.parse(JSON.stringify([work, child, terminal]));
    expect(authenticationFailureMessage(events)).toBe(message);
    expect(authenticationTurnOutput(events).map(event => event.id)).toEqual(["work", "child"]);
  });
  it.each(["rate-limited", "protocol-error", "session-expired", "transport-closed"])("does not override %s with legacy sign-in wording", (kind) => {
    const events = [{ kind: "text", role: "agent", text: "Unauthorized request for the selected model." }] as AgentMessage[];
    expect(authenticationTurn(events, kind)).toBe(false);
    expect(authenticationTurnState({ userPrompt: { id: "u", kind: "text", role: "user", text: "hi", createdAt: 1 }, events, failureKind: kind, isTail: true, inFlight: false })).toBeNull();
    const reloaded = JSON.parse(JSON.stringify([...events, { id: "failure", kind: "error_notice", message: "Provider rejected the request.", severity: "error", turnFailure: { turnId: "u", kind } }]));
    expect(authenticationTurn(reloaded)).toBe(false);
  });

  const blocked: AgentTextMessage = {
    id: "blocked",
    kind: "text",
    role: "user",
    text: "@file",
    createdAt: 1,
    authRecovery: { text: "Original expanded prompt" },
  };
  it("shows sign-in only on the blocked tail, then retains unresolved history when another message arrives", () => {
    const facts = {
      userPrompt: blocked,
      events: [],
      isTail: true,
      inFlight: false,
    };
    expect(authenticationTurnState(facts)).toBe("sign-in");
    expect(authenticationTurnState({ ...facts, isTail: false })).toBe(
      "stopped",
    );
    // An in-flight newer turn must not revive the historical auth failure.
    expect(
      authenticationTurnState({ ...facts, isTail: false, inFlight: true }),
    ).toBe("stopped");
    expect(authenticationTurnState({ ...facts, inFlight: true })).toBeNull();
  });
  it("keeps the last auth failure visible as status in a read-only transcript", () => {
    expect(authenticationTurnState({ userPrompt: blocked, events: [], isTail: true, inFlight: false, readOnly: true })).toBe("stopped");
  });
  it("shows a resolved auth state only after confirmed provider recovery", () => {
    const facts = { userPrompt: blocked, events: [], isTail: false, inFlight: false };
    expect(authenticationTurnState({ ...facts, recovered: true })).toBe("signed-in");
    expect(authenticationTurnState({ ...facts, recovered: false })).toBe("stopped");
  });
  it("gives the auth notice sole ownership of persisted OAuth errors", () => {
    const terminal = { id: "terminal", kind: "error_notice", message: "Failed to authenticate: OAuth session expired", severity: "error", recoverable: false,
      turnFailure: { turnId: blocked.id, kind: "auth-required" }, createdAt: 2 } as AgentMessage;
    const child = { ...terminal, id: "child", parentToolId: "agent" };
    expect(authenticationTurnOutput([terminal, child])).toEqual([child]);
  });
  it("carries only consecutive blocked messages as context for a new send, including after reload", () => {
    const next = {
      ...blocked,
      id: "next",
      authRecovery: undefined,
      text: "Continue",
    };
    const messages = [blocked, next];
    expect(pendingAuthenticationPrompts(messages, next.id)).toEqual([blocked]);
    expect(
      pendingAuthenticationPrompts(
        JSON.parse(JSON.stringify(messages)),
        next.id,
      ),
    ).toEqual([blocked]);
    expect(pendingAuthenticationPrompts(messages)).toEqual([]);
    const again = { ...next, authRecovery: { text: "Continue" } };
    expect(pendingAuthenticationPrompts([blocked, again])).toEqual([
      blocked,
      again,
    ]);
  });

  it("does not replay or gate a turn whose typed failure superseded an auth notice", () => {
    const nativeFailure = { id: "native", kind: "error_notice", severity: "error", message: "Request throttled.", turnFailure: { turnId: blocked.id, kind: "rate-limited" } } as AgentMessage;
    const legacy = { id: "legacy", kind: "text", role: "agent", text: "Unauthorized request." } as AgentMessage;
    const next = { ...blocked, id: "next", authRecovery: undefined, text: "Continue" };
    expect(authenticationTurnState({ userPrompt: blocked, events: [legacy, nativeFailure], failureKind: "rate-limited", isTail: true, inFlight: false })).toBeNull();
    expect(pendingAuthenticationPrompts([blocked, legacy, nativeFailure, next], next.id)).toEqual([]);
  });
  it("carries the person's own message, never a note about a failed check", () => {
    const refused = (turnId: string) => ({ id: `notice-${turnId}`, kind: "error_notice", severity: "error", recoverable: false, message: "Sign in", turnFailure: { turnId, kind: "auth-required" } }) as AgentMessage;
    const own = { ...blocked, id: "own", authRecovery: undefined }, next = { ...own, id: "next", text: "Continue" };
    const note = { ...own, id: "note", text: "Check failed: test on #42", localNote: { chatId: "chat", title: "Fix", agentId: "claude", link: "zeros://chat/chat", event: "check" } } as AgentTextMessage;
    const carried = (...messages: AgentMessage[]) => pendingAuthenticationPrompts([...messages, next], next.id).map((message) => message.id);
    expect(carried(own, refused("own"), note, refused("note"))).toEqual(["own"]);
    expect(carried(own, { ...note, steeredTurnId: "own" }, refused("own"))).toEqual(["own"]);
    expect(carried(own, refused("own"), note)).toEqual([]);
  });
  it("retains the exact expanded prompt and attachments only for the matching chat, agent, and turn", () => {
    const recovery = new AuthPromptRecovery();
    const payload: Parameters<
      import("../sessions-context").SessionsActions["sendPrompt"]
    > = [
      "chat-a",
      "expanded original",
      "@file",
      [{ type: "text", text: "file content" }],
    ];
    recovery.remember("chat-a", "claude", "turn-a", payload);
    expect(recovery.read("chat-a", "claude", "turn-a")).toBe(payload);
    expect(recovery.read("chat-b", "claude", "turn-a")).toBeUndefined();
    expect(recovery.read("chat-a", "codex", "turn-a")).toBeUndefined();
    expect(recovery.read("chat-a", "claude", "turn-b")).toBeUndefined();
    recovery.delete("chat-a");
    expect(recovery.read("chat-a", "claude", "turn-a")).toBeUndefined();
  });
  it("recovers a legacy authentication failure after reload, without replaying a completed turn", () => {
    const hi = { ...blocked, text: "hi", authRecovery: undefined };
    const failure = {
      id: "failure",
      kind: "text",
      role: "agent",
      text: "Failed to authenticate: OAuth session expired",
      createdAt: 2,
    } as AgentMessage;
    const next = { ...hi, id: "next", text: "Continue", createdAt: 3 };
    const history = JSON.parse(JSON.stringify([hi, failure, next]));
    expect(pendingAuthenticationPrompts(history, next.id)).toEqual([
      { ...hi, authRecovery: { text: "hi" } },
    ]);
    expect(pendingAuthenticationPrompts(history)).toEqual([]);
  });
  it("renders legacy auth failures separately while retaining real work", () => {
    const events = [
      {
        id: "fallback",
        kind: "tool",
        toolKind: "model_switch",
        rawInput: { toModel: "<synthetic>" },
      },
      {
        id: "error",
        kind: "text",
        role: "agent",
        text: "Failed to authenticate: OAuth session expired",
      },
      { id: "actual", kind: "tool", toolKind: "read" },
    ] as AgentMessage[];
    expect(authenticationTurn(events)).toBe(true);
    expect(authenticationTurnOutput(events).map((e) => e.id)).toEqual([
      "actual",
    ]);
    expect(
      authenticationTurn([
        {
          kind: "text",
          role: "agent",
          text: "Here is how OAuth works",
        } as AgentMessage,
      ]),
    ).toBe(false);
  });
});

describe("the chat's last message", () => {
  const row = (id: string, patch: Partial<AgentTextMessage> = {}): AgentTextMessage => ({ id, kind: "text", role: "user", text: id, createdAt: 1, ...patch });
  const from = { chatId: "child", title: "Research", agentId: "codex", link: "zeros://chat/child" };
  const note = (id: string, steeredTurnId?: string) => row(id, { steeredTurnId, localNote: { ...from, event: "done", status: "completed" } });
  const check = (steeredTurnId?: string) => row("check", { steeredTurnId, localNote: { ...from, event: "check" } });
  const own = row("own"), agent = row("agent", { localFrom: from }), other = row("other");
  it.each<[string, AgentTextMessage[], AgentTextMessage | undefined, string | undefined]>([
    ["the person's", [other, own], undefined, "own"],
    ["the person's, when a note joined", [other, own, note("n", "own")], undefined, "own"],
    ["the person's, when several notes joined", [own, note("n", "own"), note("m", "own")], undefined, "own"],
    ["the person's last one in the turn", [own, row("steer", { steeredTurnId: "own" }), note("n", "own")], undefined, "steer"],
    ["the person's, when another agent wrote too", [own, row("asked", { steeredTurnId: "own", localFrom: from }), note("n", "own")], undefined, "own"],
    ["the person's, outside the loaded part", [note("n", "own")], own, "own"],
    ["the person's, not one still queued", [own, note("n", "own"), row("queued", { queued: true })], undefined, "own"],
    ["the note that opened the turn", [own, note("n")], undefined, "n"],
    ["the note, when a note opened the turn", [own, note("n"), note("m", "n")], undefined, "m"],
    ["the note, when another agent opened the turn", [own, agent, note("n", "agent")], undefined, "n"],
    ["Auto-fix's note, when it opened the turn", [own, check(), note("n", "check")], undefined, "check"],
    ["Auto-fix's note, outside the loaded part", [note("n", "check")], check(), "check"],
    ["the person's in the turn that Auto-fix opened", [check(), row("steer", { steeredTurnId: "check" }), note("n", "check")], undefined, "steer"],
    ["the person's, when both kinds of notes joined", [own, check("own"), note("n", "own"), check("own")], undefined, "own"],
    ["the note, when Auto-fix only joined its turn", [note("n"), check("n"), note("m", "n")], undefined, "m"],
    ["the note, when the opening belongs to another turn", [note("n", "gone")], own, "n"],
    ["another agent's", [own, agent], own, "agent"],
    ["the opening of a long turn", [], own, "own"],
    ["none", [], undefined, undefined],
  ])("is %s", (_name, messages, opening, id) => {
    expect(lastUserPrompt(messages, opening)?.id).toBe(id);
  });
});
