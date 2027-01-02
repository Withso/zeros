import { describe, expect, it } from "vitest";
import { claudeUncheckedAutoCode, claudeUncheckedAutoMessage } from "@zeros/protocol/claude-auto-mode";
import { codexHookMessage } from "@zeros/protocol/provider-notice-policy";
import type { CodexModeration } from "@zeros/protocol/codex-chat";
import type { ModelFallbackInfo, WakeupNoticeInfo } from "@zeros/protocol/agent-events";
import {
  HOST_FAILED_TURN_TEXT, HOST_MODE_ASKS_TEXT, HOST_MODE_RESET_TEXT, HOST_MODEL_RESET_TEXT, HOST_OVERFLOW_TEXT, HOST_RESUME_FAILED_TEXT, HOST_SETTINGS_RESET_TEXT, HOST_SILENT_TEXT,
} from "../../../../../../engine/host/agent-sessions";
import { HOST_TRIPWIRE_TEXT } from "../../../../../../engine/host/credential-tripwire";
import { unsupportedInputNotice } from "../../../../../../../../cloud-worker/src/drivers/shared/unsupported-input";
import type { AgentMessage } from "../../../use-agent-session";
import { HOST_ENDS, hostEnd } from "../host-notes";
import { helpline, HOST_START, noticeLine, type NoticeFacts } from "../notice-words";

const FACTS: NoticeFacts = { agent: "claude", name: "Claude", now: false, last: true, failed: false, reads: false, remote: false, locales: "en-US", timeZone: "UTC" };
const CODEX = { agent: "codex", name: "Codex" };
const notice = (code: string | undefined, message: string, more: object = {}) =>
  ({ id: "n", kind: "error_notice", severity: "warning", recoverable: true, message, createdAt: 1, ...(code && { code }), ...more }) as AgentMessage;
const text = (words: string, more: object = {}) => ({ id: "t", kind: "text", role: "agent", text: words, createdAt: 1, ...more }) as AgentMessage;
const feedback = (words: string) => text(words, { messageId: "claude-feedback-1" });
const say = (message: AgentMessage, facts: Partial<NoticeFacts> = {}) => {
  const line = noticeLine(message, { ...FACTS, ...facts });
  return line && [line.title, line.code && `\`${line.code}\``, line.more, line.second, line.loud, line.main && `[${line.main.label}]`].filter(Boolean).join(" | ");
};

describe("what Auto couldn't check, and what nobody could allow", () => {
  const denied = (command: string, why = "check_failed") => ({ tool_name: "Bash", tool_input: { command }, auto_mode_unchecked: why });
  const say_ = (...steps: ReturnType<typeof denied>[]) => say(notice(claudeUncheckedAutoCode(steps), claudeUncheckedAutoMessage(steps)!));
  it("names the one step, or how many", () => {
    expect(say_(denied("rm -rf dist"))).toBe("Auto couldn’t check | `rm -rf dist` | [Switch to Manual]");
    expect(say_(denied("rm -rf a"), denied("rm -rf b"))).toBe("Auto couldn’t check 2 steps | [Switch to Manual]");
    expect(say_({ tool_name: "", tool_input: {}, auto_mode_unchecked: "check_failed" } as never)).toBe("Auto couldn’t check 1 step | [Switch to Manual]");
  });
  it("offers no button where another permission wouldn't help", () => {
    const steps = [1, 2, 3].map((n) => denied(`deploy ${n}`, "nobody_to_ask"));
    expect(say_(...steps)).toBe("3 steps skipped, nobody to approve");
    const one = noticeLine(notice(claudeUncheckedAutoCode(steps.slice(1, 2)), claudeUncheckedAutoMessage(steps.slice(1, 2))!), FACTS);
    expect(one).toMatchObject({ title: "1 step skipped, nobody to approve", words: "deploy 2" });
  });
});

describe("hooks", () => {
  it("keeps the words of the hook", () => {
    expect(say(feedback("A hook stopped Claude: Nobody may write to main."))).toBe("Stopped by a hook: Nobody may write to main");
    expect(say(feedback("A hook stopped Claude."))).toBe("Stopped by a hook");
    expect(say(feedback("A hook gave no usable answer, so it didn't check this action."))).toBe("Hook failed, nothing checked");
  });
  it("shows all of a long reason after a click", () => {
    const why = `${"Nobody may write to main, because it is protected. ".repeat(6)}\nAsk first.`, line = noticeLine(feedback(`A hook stopped Claude: ${why}`), FACTS);
    expect(line!.title.length).toBeLessThan(150);
    expect(line!.words).toBe(why.replace(/\.$/, ""));
  });
  it.each([["blocked", "Stopped by a hook"], ["stopped", "Stopped by a hook"], ["failed", "Hook failed, nothing checked"]])("says it for Codex: %s", (status, words) => {
    const said = codexHookMessage("preToolUse", true, status)!;
    expect(noticeLine(notice("codex_hook_blocked", said), { ...FACTS, ...CODEX })).toMatchObject({ title: words, words: said });
    // Another computer sends the sentence alone.
    expect(say(text(said), { ...CODEX, remote: true })).toBe(words);
  });
  it("leaves the same sentence alone where the agent wrote it", () => {
    expect(say(text("A hook stopped Claude: Nobody may write to main."))).toBeUndefined();
  });
});

describe("what goes on right now", () => {
  it.each([notice("api_retry", "Retrying"), notice("connection_lost", "Connection lost — reconnecting…")])("moves while it lasts, and nothing stays", (message) => {
    expect(noticeLine(message, { ...FACTS, now: true })).toEqual({ place: "now", title: "Reconnecting to Claude" });
    expect(noticeLine(message, FACTS)).toBeNull();
  });
  it("says that Codex checks its answer", () => {
    const message = notice("model_safety_buffering", "Verifying response…");
    expect(noticeLine(message, { ...FACTS, ...CODEX, now: true })).toEqual({ place: "now", title: "Codex checks its answer" });
    expect(noticeLine(message, { ...FACTS, ...CODEX })).toBeNull();
  });
});

describe("the other reasons", () => {
  const cloud = (kind: "question" | "elicitation" | "url") => { const { update } = unsupportedInputNotice("s", kind) as { update: { code: string; message: string } }; return notice(update.code, update.message); };
  it.each<[string, AgentMessage, Partial<NoticeFacts>]>([
    ["Rule not saved, only for this chat", feedback("Claude couldn't save this rule, so it applies to this chat only."), {}],
    ["release-notes not installed", feedback("Couldn't install the release-notes plugin."), {}],
    ["Plug-in not installed", feedback("Couldn't install a Claude plugin."), {}],
    ["Chrome isn’t set up | [Open Settings]", notice("claude-chrome-setup", "Claude in Chrome isn't set up."), {}],
    ["Not read | [Send again]", notice(undefined, "The agent did not apply your follow-up."), { agent: "antigravity", name: "Antigravity" }],
    ["node stopped, memory full", notice(undefined, "Zeros stopped node (3.1 GB) because the workspace was almost out of memory."), {}],
    ["Questions don’t work in Cloud yet", cloud("question"), {}],
    ["Link can’t open in Cloud", cloud("url"), {}],
    ["Tool can’t ask you in Cloud yet", cloud("elicitation"), {}],
    ["Safety check failed, so Codex asks", notice("review_unavailable", "Codex couldn't run its own safety check, so it asks you instead."), CODEX],
    ["Codex checks more closely now", notice("strict_safety_review", "Codex requires an explicit safety review before continuing."), CODEX],
    ["Agent stopped, folder not allowed", notice("subagent_folder_hidden", "A subagent was stopped, because a command was to start in a folder this chat can't open."), CODEX],
    ["Robin Example went back to an earlier message.", text("Robin Example went back to an earlier message.", { role: "system", wentBack: true }), {}],
    ["A part of this answer is missing. Studio Mac didn’t record it.", text("Part of this turn wasn't recorded on the other computer.", { remoteGap: true }), { remote: true, computer: "Studio Mac" }],
  ])("%s", (words, message, facts) => { expect(say(message, facts)).toBe(words); });
  it("says nothing twice", () => {
    // Above the box: what ended the answer, and what a connection needs.
    expect(say(notice("review_refusals", "x"))).toBeNull();
    expect(say(notice("command_folder_hidden", "x"))).toBeNull();
    expect(say(notice("mcp_sign_in", "Issues needs you to sign in. Open Tools to authenticate."))).toBeNull();
    // At the end of the answer.
    expect(say(text("Anything", { role: "system", hostNotice: true }), { remote: true })).toBeNull();
    expect(say(notice("claude-rate-limit:five_hour", "Claude has reached its usage limit. Wait for the limit to reset before retrying."), { failed: true })).toBeNull();
    expect(say(notice(undefined, "Something broke.", { severity: "error", recoverable: false }), { failed: true })).toBeNull();
  });
  it("never leaves out a cost", () => {
    const extra = notice("claude-rate-limit:five_hour", "Claude has reached its included usage limit. Extra usage is available.");
    expect(say(extra)).toBeNull();
    for (const facts of [{ last: false }, { reads: true }]) expect(say(extra, facts)).toBe("Extra usage | Costs extra from now on");
  });
  it("shows a notice nobody knows in its own words, all of them", () => {
    expect(noticeLine(notice("new", "The agent did something new."), FACTS)).toMatchObject({ title: "The agent did something new" });
    const long = `First line:\n${"more ".repeat(60)}end`;
    expect(noticeLine(notice("new", long), FACTS)).toMatchObject({ title: "First line", words: long });
  });
});

describe("what Codex doesn't show", () => {
  const moderated = (moderation: CodexModeration) => text("Response blocked", { moderation });
  it("is a card until the chat goes on, and a line after that", () => {
    const cyber = moderated({ mode: "block", reason: "cyber", trustedAccess: false });
    expect(noticeLine(cyber, FACTS)).toMatchObject({ place: "card", title: "Blocked by Codex", more: "Cybersecurity rules", second: "Your admin can ask for access" });
    expect(noticeLine(cyber, { ...FACTS, last: false })).toMatchObject({ place: "line", more: "Cybersecurity rules", words: "Your admin can ask for access" });
    expect(say(moderated({ mode: "block", reason: "protection" }))).toBe("Blocked by Codex | Protection rules");
    expect(say(moderated({ mode: "block" }))).toBe("Blocked by Codex");
  });
  it("always says the helpline in full", () => {
    expect(say(moderated({ mode: "hide" }))).toBe("Answer hidden by Codex");
    expect(say(moderated({ mode: "hide", replacement: "wellbeingPromptHelpline" }), { last: false })).toBe("Answer hidden by Codex. | It recommends contacting a wellbeing helpline.");
    expect(helpline({ mode: "show", annotation: "answer" })?.loud).toBe("Codex recommends contacting a wellbeing helpline.");
    expect(helpline({ mode: "show" })).toBeNull();
  });
});

describe("it woke up, or another model took over", () => {
  const woke = (info: WakeupNoticeInfo) => say(text("x", { wakeupNotice: info }));
  it("says for what", () => {
    const scheduledFor = Date.UTC(2027, 0, 2, 23, 50);
    expect(woke({ source: "loop_wakeup", reason: "Look at the checks again", scheduledFor })).toMatch(/^Woke up for “Look at the checks again”\. \| 11:50\sPM$/);
    expect(woke({ source: "schedule_wakeup", reason: "Morning summary", scheduledFor })).toMatch(/^Woke up for its task “Morning summary”\. \| 11:50\sPM$/);
    expect(woke({ source: "schedule_wakeup", reason: "Morning summary", scheduledFor: Number.NaN })).toBe("Woke up for its task “Morning summary”.");
    expect(woke({ source: "provider_activity" })).toBe("Woke up and went on.");
    expect(woke({ source: "loop_wakeup" })).toBe("Woke up and went on.");
  });
  const took = (info: Partial<ModelFallbackInfo>) => say(text("x", { modelFallback: { provider: "claude", fromModel: "claude-opus-5-6", toModel: "claude-sonnet-5-6", scope: "session", reason: "unknown", ...info } }));
  it("says why", () => {
    expect(took({ provider: "codex", reason: "cybersecurity", toModel: "gpt-6.1-sol", fromModel: null })).toBe("GPT-6.1 Sol took over, because of a safety check.");
    expect(took({ reason: "unavailable" })).toBe("Sonnet 5.6 took over, because your account can’t use Opus 5.6.");
    expect(took({ reason: "overloaded" })).toBe("Sonnet 5.6 took over, because Opus 5.6 was overloaded.");
    expect(took({ reason: "refusal" })).toBe("Sonnet 5.6 took over, because Opus 5.6 refused.");
    expect(took({ reason: "overloaded", fromModel: null })).toBe("Sonnet 5.6 took over.");
    expect(took({ reason: "settings", toModel: "claude-opus-5-6", fromSettings: { effort: "xhigh" }, toSettings: { effort: "high" } })).toBe("Opus 5.6 High took over, because Claude refused Extra High.");
  });
});

describe("another computer", () => {
  it("is known by the sentences it really writes", () => {
    expect(HOST_START).toEqual({ resumed: HOST_RESUME_FAILED_TEXT, mode: HOST_MODE_RESET_TEXT, asks: HOST_MODE_ASKS_TEXT, model: HOST_MODEL_RESET_TEXT, settings: HOST_SETTINGS_RESET_TEXT });
    expect([HOST_ENDS.silent, HOST_ENDS.flood, HOST_ENDS.secret, HOST_ENDS.failed]).toEqual([HOST_SILENT_TEXT, HOST_OVERFLOW_TEXT, HOST_TRIPWIRE_TEXT, HOST_FAILED_TURN_TEXT]);
    expect(hostEnd(HOST_SILENT_TEXT)).toBe("silent");
    expect(hostEnd("Something else")).toBeNull();
  });
  it("says what it changed before it began", () => {
    const facts = { remote: true };
    expect(say(text(HOST_RESUME_FAILED_TEXT), facts)).toBe("Started a new conversation");
    expect(say(text(HOST_MODE_RESET_TEXT), facts)).toBe("Permission not available, Claude asks");
    expect(say(text(HOST_MODE_ASKS_TEXT), facts)).toBe("Needs full access there, so Claude asks");
    expect(say(text(HOST_MODEL_RESET_TEXT), facts)).toBe("Model not available there, default used");
    expect(say(text(HOST_SETTINGS_RESET_TEXT), facts)).toBe("Effort or speed not available there, left out");
  });
});
