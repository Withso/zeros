import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { AGENT_PROVIDERS, type AgentProviderId } from "@zeros/protocol/agent-providers";
import { remoteSomeFilesText, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse } from "@/renderer/platform/bridge/agent-events";
import { activeRemoteHostBridge, watchRemotePrompts } from "@/renderer/platform/bridge/remote-host-bridge";
import type { RemoteHostPromptView } from "@/renderer/platform/bridge/remote-host-stream";
import { handoverQuestion } from "../../../../shared/agent-handover";
import type { HandoutCard } from "../../../../shared/agent-handout";
import { GithubDeclined, panelFailure } from "@/renderer/platform/bridge/remote-unavailable";
import { expectRemotePullRequest } from "../../shell/pr/remote-pull-request";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { PermissionCard } from "../agent/permission-card";
import { QuestionCard } from "../agent/question-card";
import { NOT_CONNECTED } from "./remote-chat-words";
import { useRemoteComputerOffline } from "./remote-computer-expired";

const NONE: Readonly<Record<string, RemoteHostPromptView>> = {};
/** The longest answer a host takes. */
const MAX_ANSWER = 4096;
const ALLOW = "allow", DENY = "deny", ANSWER = "answer";
/** How a host names a command, by its kind or by the provider's tool. */
const COMMANDS: ReadonlySet<string> = new Set(["Run command", "Bash"]);
/** The request is over: answered on another device, run out, or its turn ended. */
const OVER: ReadonlySet<string> = new Set(["expired", "wrong-request"]);

/** Every word that this device signs, and from what it signs: the other computer's own text could say something else. */
function pullRequestCard({ project, pullRequest: { base, body, draft, title }, files: { committed, added, leftOut } }: RemotePublishRequest) {
  return {
    title: `Do you want to open this ${draft ? "draft " : ""}pull request?`, text: body.trim() ? `${title}\n\n${body}` : title,
    contextItems: [
      `${committed ? `Commit ${committed} ${committed === 1 ? "file" : "files"} and push` : "Push"} to ${project}`, `Into ${base}`,
      ...(added.count ? [`${added.count} new: ${remoteSomeFilesText(added)}`] : []), ...(leftOut.count ? [`Left out: ${remoteSomeFilesText(leftOut)}`] : []),
    ],
  };
}

/** The host's text for the action: `<action>: <what>` first, then one line for each detail. */
export function remotePermissionRequest(chatId: string, prompt: Extract<RemoteHostPromptView, { kind: "permission" }>): RequestPermissionRequest {
  const [first = "", ...contextItems] = prompt.title.split("\n");
  const cut = first.indexOf(": ");
  const name = cut < 0 ? first : first.slice(0, cut), what = cut < 0 ? undefined : first.slice(cut + 2);
  const command = COMMANDS.has(name);
  return {
    sessionId: chatId, nativeRequestId: prompt.requestId, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true, contextItems,
    toolCall: {
      toolCallId: prompt.requestId, title: name, kind: command ? "execute" : "other",
      rawInput: { description: name, ...(what === undefined ? {} : command ? { command: what } : { file_path: what }) },
    },
    ...(prompt.publish && { ...pullRequestCard(prompt.publish), toolCall: { toolCallId: prompt.requestId, title: "Open pull request", kind: "other" as const } }),
    options: [{ optionId: ALLOW, name: "Approve once", kind: "allow_once" }, { optionId: DENY, name: "No", kind: "reject_once" }],
  };
}

/** The words that a chat on this Mac has for the same question. */
function handoutRequest(chatId: string, card: HandoutCard, chat: string | null): RequestPermissionRequest {
  const { title, text, details } = handoverQuestion({ ...card, chat }, id => AGENT_PROVIDERS[id as AgentProviderId]?.name ?? id);
  return {
    sessionId: chatId, nativeRequestId: card.askId, allowLocalPolicies: false, requiresExplicitApproval: true, approveOnce: true,
    title, text, contextItems: details, toolCall: { toolCallId: card.askId, title, kind: "other" },
    options: [{ optionId: ALLOW, name: "Approve once", kind: "allow_once" }, { optionId: DENY, name: "No", kind: "reject_once" }],
  };
}

/** What this app itself knows the other chat as. */
function chatNamed({ draft: { to } }: HandoutCard): string | null {
  if (to.kind !== "chat" || to.chat.at !== "computer") return null;
  const { computerId, workspaceId, chatId } = to.chat;
  return activeRemoteHostBridge()?.content(computerId)?.workspaces[workspaceId]?.chats.find(row => row.chatId === chatId)?.title || null;
}

function questionRequest(chatId: string, prompt: Extract<RemoteHostPromptView, { kind: "question" }>): QuestionRequest {
  return {
    sessionId: chatId, questionId: prompt.requestId, nativeRequestId: prompt.requestId, source: "native_rpc", blocking: true, expiresAt: prompt.expiresAt,
    questions: [{ id: ANSWER, prompt: prompt.prompt, options: [], allowOther: true }],
  };
}

/** What an agent on another computer asks this person in one of its chats, one request at a time. */
export function RemoteApprovals({ chatId, surfaceActive }: { chatId: string; surfaceActive: boolean }) {
  const target = useMemo(() => parseRemoteScopedId(chatId), [chatId]);
  const prompts = useSyncExternalStore(watchRemotePrompts, () => (target && activeRemoteHostBridge()?.content(target.hostId)?.prompts) || NONE);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const prompt = target && Object.values(prompts).find(asked => asked.workspaceId === target.workspaceId && asked.chatId === target.id && !sending.has(asked.requestId));

  const answer = useCallback((asked: RemoteHostPromptView, response: { decision: "allow" | "deny" } | { text: string }) => {
    if (!target) return;
    const { requestId, resolverEpoch, turnId, kind, workspaceId } = asked, { hostId } = target;
    setSending(current => new Set(current).add(requestId));
    const again = (description: string) => {
      setSending(current => new Set([...current].filter(id => id !== requestId)));
      toast.error("Couldn't send your answer", { description, id: `remote-answer-${requestId}` });
    };
    if ("text" in response && response.text.length > MAX_ANSWER) return again(`Keep it under ${MAX_ANSWER.toLocaleString("en")} characters.`);
    const bridge = activeRemoteHostBridge();
    void (bridge ? bridge.answer(hostId, { destination: { hostId, workspaceId }, requestId, resolverEpoch, turnId, kind } as never, response) : Promise.reject(new Error("off"))).then(result => {
      if (result.ok) {
        if (asked.kind === "permission" && asked.publish && "decision" in response && response.decision === "allow") expectRemotePullRequest(remoteWorkspaceKey(target));
        return;
      }
      // Whatever became of it is in the chat, from the host itself.
      if (OVER.has(result.reason ?? "")) toast.info("That request is no longer waiting.", { id: `remote-answer-${requestId}` });
      else if (asked.kind === "permission" && asked.publish) {
        const failure = panelFailure(result.reason ?? "");
        // Declined in the question about GitHub: the card is back, and says enough.
        if (failure instanceof GithubDeclined) setSending(current => new Set([...current].filter(id => id !== requestId)));
        else again(failure.message);
      }
      else again("The other computer couldn't confirm your answer. Try again.");
    }, () => again(NOT_CONNECTED));
  }, [target]);

  const asked = useSyncExternalStore(watchRemotePrompts, () => activeRemoteHostBridge()?.handout(chatId) ?? null);
  const card = asked && !sending.has(asked.askId) ? asked : null;
  const pressCard = useCallback(async (askId: string, yes: boolean) => {
    setSending(current => new Set(current).add(askId));
    const pressed = await activeRemoteHostBridge()?.pressHandout(askId, yes) ?? "again";
    if (pressed === "over") toast.info("That request is no longer waiting.", { id: `remote-answer-${askId}` });
    if (pressed !== "again") return;
    setSending(current => new Set([...current].filter(id => id !== askId)));
    toast.error("Couldn't send your answer", { description: "The other computer couldn't confirm your answer. Try again.", id: `remote-answer-${askId}` });
  }, []);
  const cardRequest = useMemo(() => card && handoutRequest(chatId, card, chatNamed(card)), [chatId, card]);
  const permission = prompt?.kind === "permission" ? prompt : null, question = prompt?.kind === "question" ? prompt : null;
  const permissionRequest = useMemo(() => permission && remotePermissionRequest(chatId, permission), [chatId, permission]);
  const questionCard = useMemo(() => question && questionRequest(chatId, question), [chatId, question]);
  const disabledReason = useRemoteComputerOffline(target && remoteWorkspaceKey(target)) ? NOT_CONNECTED : undefined;
  // A hidden chat's card would still hear the keyboard.
  if (!surfaceActive) return null;
  if (permission && permissionRequest) return (
    <PermissionCard key={permission.requestId} request={permissionRequest} disabledReason={disabledReason} onRespond={({ outcome }: RequestPermissionResponse) =>
      answer(permission, { decision: outcome.outcome === "selected" && outcome.optionId === ALLOW ? "allow" : "deny" })} />
  );
  if (question && questionCard) return (
    <QuestionCard key={question.requestId} request={questionCard} disabledReason={disabledReason} onRespond={({ outcome }: QuestionResponse) =>
      answer(question, { text: outcome.outcome === "answered" ? outcome.answers[0]?.freeText ?? "" : "" })} />
  );
  if (card && cardRequest) return (
    <PermissionCard key={card.askId} request={cardRequest} disabledReason={disabledReason} onRespond={({ outcome }: RequestPermissionResponse) =>
      void pressCard(card.askId, outcome.outcome === "selected" && outcome.optionId === ALLOW)} />
  );
  return null;
}
