import { describe, expect, it } from "vitest";
import type { AgentErrorNoticeMessage } from "@zeros/protocol/agent-messages";
import { PROVIDER_OUTAGE_CODE } from "@zeros/protocol/provider-notice-policy";
import { LOCAL_INTERRUPTION_PREFIX } from "../../../../../../../shared/turn-failure";
import { turnFailureForCard } from "../../../turn-failure";
import { atTime, failureWords, hasPlace, limitName, stopWords, type FailureContext, type FailureWords } from "../failure-words";

const NOW = new Date(2027, 0, 2, 20, 0).getTime(), TEN_TO_MIDNIGHT = new Date(2027, 0, 2, 23, 50).getTime();
type Err = Partial<Omit<AgentErrorNoticeMessage, "kind">> & { kind?: string; message: string };
/** As the app does it: an error of the answer becomes a failure, and that becomes words. */
function words(provider: string, { kind = "protocol-error", ...more }: Err, context: Partial<FailureContext> = {}): FailureWords {
  const notice = { id: "n1", severity: "error", recoverable: false, createdAt: 2, turnFailure: { turnId: "u1", kind }, ...more, kind: "error_notice" } as AgentErrorNoticeMessage;
  const failure = turnFailureForCard({ events: [notice], turnId: "u1", provider })!;
  const name = ({ claude: "Claude", codex: "Codex", cursor: "Cursor", opencode: "OpenCode", antigravity: "Antigravity" } as Record<string, string>)[provider]!;
  return failureWords(failure, notice, { agent: provider, name, now: NOW, ...context });
}
const short = ({ place, title, more, main, also, details, words: own }: FailureWords) =>
  [place, [title, more].filter(Boolean).join(" / "), [details && "Details", also?.label, main?.label].filter(Boolean).join(", "), own].filter((part) => part !== undefined && part !== "").join(" | ");

describe("what a failed answer says", () => {
  it.each<[string, string, Err, Partial<FailureContext>?]>([
    ["box | Sign in to Codex | Sign in", "codex", { kind: "auth-required", message: "Not signed in." }],
    ["box | Signed in to Codex | Continue", "codex", { kind: "auth-required", message: "Not signed in." }, { signedIn: true }],
    ["box | Key not accepted | Change key", "claude", { kind: "auth-required", message: "Invalid API key · Fix external API key" }],
    ["card | Claude subscriptions are off / Turned off by your organization | Use API key", "claude", { message: "Your organization has disabled Claude subscription access for Claude Code. Use an Anthropic API key instead." }],
    ["card | Sign-in not allowed / Set by your organization | Open Settings", "claude", { kind: "auth-required", code: "org_config_refused", message: "Refused." }],
    ["card | Sign-in not allowed / Set by your organization | Details, Open Settings", "claude", { message: "Claude could not start. Sign in using an organization allowed by your administrator, then retry." }],
    ["card | New terms from Anthropic / Accept them first | Read them", "claude", { code: "consumer_terms_accept_on_web", message: "Accept the new terms." }],
    ["card | New terms from Anthropic / Accept them first | Read them, Try again", "claude", { code: "consumer_terms_accept_on_web", message: "Accept the new terms." }, { readTerms: true }],
    ["card | New terms from Anthropic / Accept them in the terminal | Open terminal", "claude", { code: "consumer_terms_review_in_terminal", message: "Run claude." }],
    ["card | New terms from Anthropic / Accept them first | Read them", "claude", { code: "consumer_terms_review_in_terminal", message: "Run claude." }, { cloud: true }],
    ["card | AWS sign-in expired | Try again, Open Settings", "claude", { message: "ExpiredTokenException: The security token included in the request is expired" }],
    ["card | AWS sign-in not accepted | Try again, Open Settings", "claude", { message: "UnrecognizedClientException: The security token included in the request is invalid" }],
    ["card | Google Cloud refused / Check your project’s rights | Details, Open Settings", "claude", { message: "Google Cloud authentication failed · check GCP IAM permissions · API Error: 403 Permission denied." }],
    ["box | 5-hour limit reached | Details, Resume at 11:50 PM", "claude", { kind: "rate-limited", message: "You've hit your session limit · resets 11:50pm", limitResetsAt: TEN_TO_MIDNIGHT }, { resume: { waiting: false } }],
    ["box | 5-hour limit reached / Until 11:50 PM | Details, Try again", "claude", { kind: "rate-limited", message: "You've hit your session limit · resets 11:50pm", limitResetsAt: TEN_TO_MIDNIGHT }],
    ["box | Resumes at 11:50 PM / Keep Zeros open | Cancel", "claude", { kind: "rate-limited", message: "You've hit your session limit", limitResetsAt: TEN_TO_MIDNIGHT }, { resume: { waiting: true } }],
    ["box | Resumes at 11:50 PM | Cancel", "claude", { kind: "rate-limited", message: "You've hit your session limit", limitResetsAt: TEN_TO_MIDNIGHT }, { resume: { waiting: true }, cloud: true }],
    ["box | 5-hour limit reached | Details, Try again", "claude", { kind: "rate-limited", message: "You've hit your session limit", limitResetsAt: NOW - 1 }, { resume: { waiting: false } }],
    ["box | Usage limit reached | Details, Try again", "opencode", { kind: "rate-limited", message: "Usage limit reached." }],
    ["box | Too many requests | Try again at 11:50 PM", "claude", { kind: "rate-limited", message: "Too many requests.", retryAt: TEN_TO_MIDNIGHT }],
    ["box | Budget used up / An admin can raise it | Open Settings", "codex", { kind: "rate-limited", code: "projectSpendLimitExceeded", message: "Budget exhausted." }],
    ["box | Budget used up / An admin can raise it", "codex", { kind: "rate-limited", code: "projectSpendLimitExceeded", message: "Budget exhausted." }, { cloud: true }],
    ["card | Blocked by Codex / Biology rules", "codex", { code: "bioPolicy", message: "Blocked." }],
    ["card | Blocked by Codex / A hook doesn’t allow it", "codex", { code: "inferenceHookDenied", message: "Denied." }],
    ["box | Opus 5.6 not available | Choose another model", "claude", { kind: "model-unavailable", message: "You don't have access to the model." }, { model: "Opus 5.6" }],
    ["card | Claude is overloaded / Try again in a few minutes | Details, Try again", "claude", { code: PROVIDER_OUTAGE_CODE, message: "API Error: 529 Overloaded." }],
    ["card | Claude is still overloaded / Try again in a few minutes | Details, Try again", "claude", { code: PROVIDER_OUTAGE_CODE, message: "API Error: 529 Overloaded." }, { again: true }],
    ["card | Cursor can’t be reached | Details, Try again", "cursor", { code: PROVIDER_OUTAGE_CODE, message: "Service Unavailable." }],
    ["box | Connection lost | Details, Try again", "claude", { kind: "transport-closed", message: "Claude network failure: fetch failed" }],
    ["box | Took too long | Details, Try again", "codex", { kind: "timeout", message: "The turn timed out." }],
    ["box | Answer not finished / Zeros was closed | Try again", "codex", { id: `${LOCAL_INTERRUPTION_PREFIX}u1`, kind: "transport-closed", message: "Stopped." }],
    ["box | Answer not finished / Zeros was closed | Continue", "codex", { id: `${LOCAL_INTERRUPTION_PREFIX}u1`, kind: "transport-closed", message: "Stopped." }, { worked: true }],
    ["box | Issues not allowed / By your Cursor team | Go on without it", "cursor", { code: "mcp_servers_blocked", message: "Your Cursor team blocks this MCP server: Issues (not on your team's allowlist). Retry sends without it; manage servers in Settings → Integrations." }],
    ["box | Issues and Docs not allowed / By your Cursor team | Go on without them", "cursor", { code: "mcp_servers_blocked", message: "Your Cursor team blocks these MCP servers: Issues and Docs. Retry sends without them; manage servers in Settings → Integrations." }],
    ["card | Claude couldn’t start / Proxy isn’t valid | Details, Try again", "claude", { message: "Claude could not start. Correct or remove the invalid proxy configuration, then retry." }],
    ["card | Codex couldn’t start | Details, Try again", "codex", { message: "codex app-server boot failed at initialize: no answer" }],
    ["card | Antigravity couldn’t start / Its program isn’t there | Details, Try again", "antigravity", { message: "Antigravity isn't available on this computer." }],
    ["card | OpenCode stopped | Details, In a new chat, Try again", "opencode", { message: "[opencode] stdout closed" }],
    ["box | Took too long | Details, Try again", "opencode", { message: "[opencode] ACP turn timed out waiting for activity" }],
    ["card | Tool “search” didn’t load / Turn it off | Details, Open Settings", "antigravity", { message: "Antigravity couldn't load the MCP tool \"search\", so it stopped before replying. Turn that tool or its server off in Settings → MCP." }],
    ["box | GPT-6.2 Sol not available | Details, Choose another model", "codex", { message: "Your Codex connection can't use gpt-6.2-sol. Pick another model." }, { model: "GPT-6.2 Sol" }],
    ["card | New terms from Anthropic / Accept them first | Read them", "claude", { message: "Claude could not start. Accept Anthropic's updated Consumer Terms on claude.ai, then retry." }],
    ["card | Codex couldn’t finish | Details, Try again", "codex", { message: "Codex reported an error without an explanation." }],
    ["card | Claude stopped / Your copy is older: 2.1.190 | Details, Open Settings, Try again", "claude", { kind: "transport-closed", message: "Claude Code process exited with code 1", providerBinary: { source: "override", cause: "process-exited", version: "2.1.190", bundledVersion: "2.1.337" } }],
    ["card | Cursor couldn’t finish | In a new chat, Continue", "cursor", { message: "Cursor run failed." }, { goesOn: true }],
    ["card | Background work failed | In a new chat, Try again", "claude", { code: "claude-background-failed", message: "Background work failed." }],
    ["card | Stopped by Zeros / Antigravity didn’t ask first | In a new chat, Try again", "antigravity", { message: "Antigravity acted without asking, so Zeros stopped this turn." }],
    ["card | Two tools named “search” / Turn one off | Details, Open Settings", "antigravity", { message: "Antigravity found two MCP tools named \"search\" from Issues, so it stopped before replying. Turn one of them off in Settings → MCP." }],
    ["card | Conversation lost / Everything here is kept | In a new chat", "codex", { kind: "session-expired", message: "Thread not found." }],
    ["card | Codex couldn’t finish | Details, Try again", "codex", { message: "Codex turn failed before confirming completion." }],
    ["card | Claude couldn’t finish | In a new chat, Try again | One of the files in this message has a name with more than two hundred letters.", "claude", { message: "One of the files in this message has a name with more than two hundred letters." }],
    ["box | Chat too long | In a new chat, Compact and go on", "codex", { code: "contextWindowExceeded", message: "Too long." }, { compacts: true }],
    ["box | Chat too long | In a new chat", "codex", { code: "contextWindowExceeded", message: "Too long." }],
  ])("%s", (expected, provider, error, context) => {
    expect(short(words(provider, error, context))).toBe(expected);
  });

  const cloud = (reason: string, more: object = {}) => ({ cloud: { source: "provider", provider: "claude", reason, ...more } as never });
  it.each<[string, Err, Partial<FailureContext>?]>([
    ["box | Sign in to Claude | Sign in", { kind: "auth-required", message: "Rejected.", ...cloud("auth-required") }],
    ["box | Waiting for Robin / Has to sign in | Try again", { kind: "auth-required", message: "Rejected.", ...cloud("auth-required", { loginRequiredFrom: "creator" }) }, { creator: "Robin Example" }],
    ["box | Waiting for the creator / Has to sign in | Try again", { kind: "auth-required", message: "Rejected.", ...cloud("auth-required", { loginRequiredFrom: "creator" }) }],
    ["box | Workspace has no creator / An admin can choose one | Try again", { message: "No creator.", ...cloud("creator-required") }],
    ["box | Workspace has no creator | Try again, Choose one", { message: "No creator.", ...cloud("creator-required") }, { mayReassign: true }],
    ["box | Confirm your account | Open claude.ai", { kind: "verification-required", message: "Verify.", ...cloud("verification-required") }],
    ["box | Couldn’t start | Try again", { kind: "cloud-credentials-unavailable", message: "Unavailable.", ...cloud("credentials-unavailable") }],
    ["card | Conversation lost / Everything here is kept | In a new chat", { kind: "session-expired", message: "Gone.", ...cloud("session-expired") }],
  ])("in Cloud: %s", (expected, error, context) => {
    expect(short(words("claude", error, { cloud: true, ...context }))).toBe(expected);
  });

  it("is red only where something broke", () => {
    expect(words("claude", { kind: "transport-closed", message: "fetch failed" }).red).toBe(true);
    expect(words("claude", { kind: "auth-required", message: "Not signed in." }).red).toBeUndefined();
    expect(words("claude", { kind: "rate-limited", message: "You've hit your session limit" }).red).toBeUndefined();
  });

  it("says the program's words without the name that stands there already", () => {
    expect(words("claude", { code: PROVIDER_OUTAGE_CODE, message: "Claude is temporarily unavailable: API Error: 529 Overloaded." }).details).toBe("API Error: 529 Overloaded.");
  });

  it("keeps a program's raw account words out, as today", () => {
    const access = words("claude", { message: "AccessDeniedException: User arn:aws:iam::000000000000:user/fixture cannot perform bedrock:InvokeModel" });
    expect(JSON.stringify(access)).not.toMatch(/arn:aws|Exception/);
  });

  it.each<[string, Err]>([
    ["Claude was overloaded", { code: PROVIDER_OUTAGE_CODE, message: "API Error: 529 Overloaded." }],
    ["Too many requests", { kind: "rate-limited", message: "Too many requests." }],
    ["Not signed in", { kind: "auth-required", message: "Not signed in." }],
    ["Account not confirmed", { kind: "verification-required", message: "Verify." }],
    ["Sign-in didn’t arrive", { kind: "cloud-credentials-unavailable", message: "Gone." }],
    ["Answer couldn’t be read", { message: "Agent response failure" }],
    ["Conversation lost", { kind: "session-expired", message: "Gone." }],
    ["Connection lost", { kind: "transport-closed", message: "fetch failed" }],
    ["5-hour limit reached", { kind: "rate-limited", message: "You've hit your session limit", limitResetsAt: TEN_TO_MIDNIGHT }],
  ])("later says only: %s", (title, error) => {
    expect(words("claude", error, { resume: { waiting: true } }).past.title).toBe(title);
  });
});

describe("the words in it", () => {
  it.each([
    ["You've hit your session limit · resets 11:50pm", "5-hour limit reached"], ["You've hit your weekly limit · resets Jan 9", "Weekly limit reached"],
    ["You've hit your Opus limit · resets Jan 9", "Opus limit reached"], ["You exceeded your daily limit", "Daily limit reached"], ["You've hit your usage limit.", "Usage limit reached"],
  ])("names the limit in %s", (said, name) => expect(limitName(said)).toBe(name));

  it("says the day when it isn't today", () => {
    expect(atTime(TEN_TO_MIDNIGHT, NOW)).toMatch(/^at 11:50\sPM$/);
    expect(atTime(new Date(2027, 0, 5, 7, 0).getTime(), NOW)).toMatch(/^Tuesday at 7:00\sAM$/);
    expect(atTime(new Date(2027, 0, 20, 7, 0).getTime(), NOW)).toMatch(/^Jan 20 at 7:00\sAM$/);
  });
});

describe("an answer that ended by itself", () => {
  it.each([
    ["cancelled", undefined, "Stopped"], ["cancelled", "worker_silent", "Workspace didn’t answer"], ["cancelled", "idle_stop", "Workspace went to sleep"], ["blocking_limit", undefined, "Usage limit reached"],
  ] as const)("%s %s is a line", (stop, cause, title) => {
    const said = stopWords(stop, cause)!;
    expect([said.title, hasPlace(said)]).toEqual([title, false]);
  });
  it("offers to go on, and says what that costs", () => {
    expect(stopWords("max_tokens", undefined)).toMatchObject({ place: "box", title: "Answer cut off", main: { do: "continue" } });
    expect(stopWords("budget_exhausted", undefined)).toMatchObject({ place: "box", title: "Budget used up", more: "Continuing costs more", main: { do: "continue" } });
  });
  it("says nothing about a good end", () => expect(stopWords("end_turn", undefined)).toBeNull());
});
