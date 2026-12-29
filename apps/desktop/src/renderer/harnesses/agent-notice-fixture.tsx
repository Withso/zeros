import { useEffect, useState } from "react";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { PROVIDER_OUTAGE_CODE } from "@zeros/protocol/provider-notice-policy";
import { AuthenticationNotice } from "../features/agent/authentication-notice";
import { LimitAwareFailureCard } from "../features/agent/limit-aware-failure-card";
import { LIMIT_RESUME_TICK_MS, LimitResumes, setLimitResumes } from "../features/agent/limit-resume";
import { BLANK, useSessionsStore } from "../features/agent/sessions-store";
import { TurnFailureCard } from "../features/agent/turn-failure-card";
import { turnFailureForCard } from "../features/agent/turn-failure";
import { EventRowRenderer } from "../features/agent/renderers/event-row-renderer";
import type { RendererContext } from "../features/agent/renderers/types";

const usageLimit: AgentMessage = {
  id: "usage-limit",
  kind: "error_notice",
  createdAt: 1,
  severity: "error",
  recoverable: false,
  message:
    "Error: You've hit your usage limit. Visit https://example.com/usage to purchase more credits or try again after your limit resets.",
  turnFailure: { turnId: "usage-prompt", kind: "rate-limited" },
};
const verification: AgentMessage = {
  id: "provider-verification",
  kind: "error_notice",
  createdAt: 2,
  severity: "warning",
  recoverable: true,
  code: "model_safety_buffering",
  message: "Codex is checking the response with gpt-6.1-sol (safety review).",
};
const savedWarning: AgentMessage = {
  id: "notice-saved-codex-turn-warning-0",
  kind: "error_notice",
  createdAt: 3,
  severity: "warning",
  recoverable: true,
  message: "Configured service tier ultrafast is not advertised as supported for this model.",
};
const failure = turnFailureForCard({
  events: [usageLimit],
  turnId: "usage-prompt",
  status: "failed",
})!;
const customBinary = turnFailureForCard({
  events: [{
    id: "custom-binary", kind: "error_notice", createdAt: 4, severity: "error", recoverable: false,
    message: "Claude could not start. Update the configured Claude runtime or Zeros to a supported version, then retry.",
    turnFailure: { turnId: "binary-prompt", kind: "protocol-error" },
    providerBinary: { source: "override", cause: "cli_version_too_old", version: "1.0.10", bundledVersion: "1.0.40" },
  }],
  turnId: "binary-prompt",
  provider: "claude",
  status: "failed",
})!;
const setupFailures = [
  { kind: "verification-required", message: "Claude: Complete organization verification at https://example.com/verify, then retry." },
  { kind: "cloud-credentials-unavailable", message: "Claude: Could not load Bedrock credentials. Refresh your AWS credentials and retry." },
].map(({ kind, message }) => turnFailureForCard({
  events: [], turnId: "setup-prompt", recoveryFailure: { kind, message }, status: "failed",
})!);

const outages = (["claude", "codex", "cursor"] as const).flatMap((provider) => [
  { place: "local", provider, folder: "/fixture/app" },
  { place: "cloud", provider, folder: "cloud://fixture/app" },
]).map(({ place, provider, folder }) => {
  const name = { claude: "Claude", codex: "Codex", cursor: "Cursor" }[provider];
  return {
    place, provider, folder,
    failure: turnFailureForCard({
      events: [{
        id: `outage-${place}-${provider}`, kind: "error_notice", createdAt: 5, severity: "error", recoverable: false,
        message: place === "cloud"
          ? "The provider could not be reached or is temporarily unavailable. Try again later."
          : `${name} is temporarily unavailable: ${provider === "claude"
            ? "API Error: 529 Overloaded. If this persists, check https://status.claude.com"
            : provider === "codex" ? "Selected model is at capacity. Please try a different model." : "Service unavailable"}`,
        ...(place === "cloud"
          ? { cloud: { source: "provider", provider, reason: "provider-unavailable" } }
          : { code: PROVIDER_OUTAGE_CODE }),
        turnFailure: { turnId: "outage-prompt", kind: place === "local" && provider === "codex" ? "rate-limited" : "transport-closed" },
      }],
      turnId: "outage-prompt", provider, status: "failed",
    })!,
  };
});

const LIMIT_RESETS_AT = Date.now() + 140 * 60_000;
const limited = (["local", "cloud"] as const).map((place) => {
  const provider = place === "local" ? "claude" : "codex", chatId = `limited-${place}`;
  const folder = place === "local" ? "/fixture/app" : "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
  const messages: AgentMessage[] = [
    { id: "limit-prompt", kind: "text", role: "user", text: "Fix the race", createdAt: 1 },
    {
      id: "limit-notice", kind: "error_notice", createdAt: 2, severity: "error", recoverable: false, limitResetsAt: LIMIT_RESETS_AT,
      message: place === "local" ? "Claude rate limit: You've hit your session limit" : "The provider's usage or rate limit was reached. Try again later.",
      ...(place === "cloud" ? { cloud: { source: "provider", provider, reason: "rate-limited" } as const } : {}),
      turnFailure: { turnId: "limit-prompt", kind: "rate-limited" },
    },
  ];
  return { place, provider, chatId, folder, messages, failure: turnFailureForCard({ events: messages, turnId: "limit-prompt", provider, status: "failed" })! };
});

/** The real card and the real wait, over chats that only exist here. */
function UsageLimitFixture() {
  const [sent, setSent] = useState<string[]>([]);
  useEffect(() => {
    const store = useSessionsStore.getState();
    for (const { chatId, folder, provider, messages } of limited) store.setSession(chatId, {
      ...BLANK, agentId: provider, cwd: folder, status: "ready", transcriptState: "resident", messages,
      cloudOutbox: { rows: [], states: { "limit-prompt": "failed" }, pendingCount: 0, waiting: false },
    });
    const resumes = new LimitResumes({
      now: Date.now, settingOn: () => false, account: () => "person", lastStop: () => null, reachable: () => true, idle: () => true, closed: () => false,
      chat: (id) => {
        const chat = limited.find((candidate) => candidate.chatId === id);
        return chat && { id, folder: chat.folder, agentId: chat.provider, agentName: null, model: null, effort: "high", permissionMode: "tool-approval",
          title: "Fix the race", createdAt: 1, updatedAt: 1 };
      },
      session: (id) => useSessionsStore.getState().sessions[id], sessions: () => useSessionsStore.getState().sessions,
      prepare: async () => true,
      retry: async (chatId, _stop, message) => { setSent((all) => [...all, `${chatId}:${message.id}`]); },
    }, 0);
    setLimitResumes(resumes);
    const timer = setInterval(() => void resumes.tick(), LIMIT_RESUME_TICK_MS);
    return () => { clearInterval(timer); setLimitResumes(null); };
  }, []);
  return (
    <section id="usage-limit-failures" className="mx-auto w-full max-w-3xl">
      {limited.map(({ place, chatId, folder, failure }) => (
        <div key={place} data-usage-limit={place}>
          <LimitAwareFailureCard resumeChatId={chatId} failure={failure} folder={folder} onRetry={() => {}} onRetryNewChat={place === "local" ? () => {} : undefined} />
        </div>
      ))}
      <output id="usage-limit-sent" className="sr-only">{sent.join(",")}</output>
    </section>
  );
}

export function AgentNoticeFixture({ ctx }: { ctx: RendererContext }) {
  const [retries, setRetries] = useState(0);
  const [freshRetries, setFreshRetries] = useState(0);
  const [warmups, setWarmups] = useState(0);
  const [signIns, setSignIns] = useState(0);
  const [setupRetries, setSetupRetries] = useState(0);
  const [binarySettings, setBinarySettings] = useState<string[]>([]);
  return (
    <>
      <section id="agent-notice-fixture" className="mx-auto w-full max-w-3xl">
        <TurnFailureCard
          failure={failure}
          onRetry={() => {
            setRetries((count) => count + 1);
            throw new Error("Retry failed. See https://example.com/support");
          }}
          onRetryNewChat={() => setFreshRetries((count) => count + 1)}
          onRetryNewChatIntent={() => setWarmups((count) => count + 1)}
        />
        <EventRowRenderer message={savedWarning} ctx={ctx} />
        <EventRowRenderer message={verification} ctx={ctx} />
        <AuthenticationNotice
          name="Agent"
          onSignIn={() => setSignIns((count) => count + 1)}
        />
        {setupFailures.map((setupFailure) => (
          <div key={setupFailure.kind} data-setup-failure={setupFailure.kind}>
            <TurnFailureCard
              failure={setupFailure}
              onRetry={() => setSetupRetries((count) => count + 1)}
              onRetryNewChat={() => setFreshRetries((count) => count + 1)}
            />
          </div>
        ))}
        <output id="agent-notice-actions" className="sr-only">
          {JSON.stringify({ retries, freshRetries, warmups, signIns, setupRetries })}
        </output>
      </section>
      <section id="custom-binary-failure" className="mx-auto w-full max-w-3xl">
        <TurnFailureCard
          failure={customBinary}
          folder="/fixture/app"
          onRetry={() => {}}
          onReconnect={(provider) => setBinarySettings((opened) => [...opened, provider ?? ""])}
        />
        <output id="custom-binary-settings" className="sr-only">{binarySettings.join(",")}</output>
      </section>
      <section id="provider-outage-failures" className="mx-auto w-full max-w-3xl">
        {outages.map(({ place, provider, folder, failure }) => (
          <div key={`${place}-${provider}`} data-outage={`${place}-${provider}`}>
            <TurnFailureCard failure={failure} folder={folder} onRetry={() => {}} onRetryNewChat={() => {}} />
          </div>
        ))}
      </section>
      <UsageLimitFixture />
    </>
  );
}
