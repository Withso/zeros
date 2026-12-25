import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { remoteSomeFilesText, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import type { RemoteQuestionAnswers } from "@zeros/protocol/remote-questions";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse } from "@/renderer/platform/bridge/agent-events";
import { activeRemoteHostBridge, watchRemotePrompts } from "@/renderer/platform/bridge/remote-host-bridge";
import type { RemoteHostPromptView } from "@/renderer/platform/bridge/remote-host-stream";
import { GithubDeclined, panelFailure } from "@/renderer/platform/bridge/remote-unavailable";
import { expectRemotePullRequest } from "../../shell/pr/remote-pull-request";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { PermissionCard } from "../agent/permission-card";
import { PlanReviewCard } from "../agent/plan-review-card";
import { QuestionCard } from "../agent/question-card";
import { readPlan } from "../agent/renderers/plan-body";
import { useSessionsStore } from "../agent/sessions-store";
import type { ChatThread } from "../../state/store";
import { HandoutApproval } from "./handout-approval";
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
function publishCard({ project, pullRequest: { head, base, body, draft, title }, files: { committed, added, leftOut } }: RemotePublishRequest, workspaceId: string) {
  return {
    title: `Do you want to open this ${draft ? "draft " : ""}pull request?`, text: body.trim() ? `${title}\n\n${body}` : title,
    contextItems: [
      `${committed ? `Commit ${committed} ${committed === 1 ? "file" : "files"} and push` : "Push"} to ${project}`, head === `zeros/${workspaceId}` ? `Into ${base}` : `From ${head} into ${base}`,
      ...(added.count ? [`${added.count} new: ${remoteSomeFilesText(added)}`] : []), ...(leftOut.count ? [`Left out: ${remoteSomeFilesText(leftOut)}`] : []),
    ],
  };
}

/** The newest plan while nobody has decided about it. An earlier one was answered, or its turn is over. */
function openPlan(messages: readonly AgentMessage[]): string | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.kind === "text" && message.role === "user" && !message.steeredTurnId) return null;
    if (message.kind !== "tool" || message.toolKind !== "switch_mode") continue;
    const plan = readPlan(message.rawInput);
    if (plan) return message.status === "completed" || message.status === "failed" ? null : plan;
  }
  return null;
}

/** The finished plan that this asks about, as it stands in the chat. Null: it asks for something else, or the plan can't be read
 * there, and the ordinary card says all that is asked. Only Claude's steps carry their tool's name. With another agent that name can
 * be the model's own words, and this card would hide the command behind it. An earlier computer sends the tool's whole input here,
 * and no plan to the chat. */
export function useAskedPlan({ id, agentId }: Pick<ChatThread, "id" | "agentId">, prompt: RemoteHostPromptView | null | undefined): string | null {
  const asks = agentId === "claude" && prompt?.kind === "permission" && /^ExitPlanMode: (?!\{)/.test(prompt.title);
  return useSessionsStore(state => asks ? openPlan(state.sessions[id]?.messages ?? []) : null);
}

/** The host's text for the action: `<action>: <what>` first, then one line for each detail. */
export function remotePermissionRequest(chatId: string, prompt: Extract<RemoteHostPromptView, { kind: "permission" }>): RequestPermissionRequest {
  const [first = "", ...contextItems] = prompt.title.split("\n");
  const cut = first.indexOf(": ");
  const name = cut < 0 ? first : first.slice(0, cut), what = cut < 0 ? undefined : first.slice(cut + 2);
  const command = COMMANDS.has(name), pullRequestCard = (request: RemotePublishRequest) => publishCard(request, prompt.workspaceId);
  return {
    // With choices it is Local's own card, whose rules the other computer keeps. Without, a person answers for once and starts on No.
    sessionId: chatId, nativeRequestId: prompt.requestId, allowLocalPolicies: false, ...(prompt.options ? { useOptionNames: true } : { requiresExplicitApproval: true, approveOnce: true }), contextItems,
    toolCall: {
      toolCallId: prompt.requestId, title: name, kind: command ? "execute" : "other",
      rawInput: { description: name, ...(what === undefined ? {} : command ? { command: what } : { file_path: what }) },
    },
    ...(prompt.publish && { ...pullRequestCard(prompt.publish), toolCall: { toolCallId: prompt.requestId, title: "Open pull request", kind: "other" as const } }),
    options: prompt.options ?? [{ optionId: ALLOW, name: "Approve once", kind: "allow_once" }, { optionId: DENY, name: "No", kind: "reject_once" }],
  };
}

function questionRequest(chatId: string, prompt: Extract<RemoteHostPromptView, { kind: "question" }>): QuestionRequest {
  return {
    sessionId: chatId, questionId: prompt.requestId, nativeRequestId: prompt.requestId, source: "native_rpc", blocking: true, expiresAt: prompt.expiresAt,
    questions: prompt.questions?.map((question, place) => ({
      id: String(place), prompt: question.prompt, multiSelect: question.several, allowOther: question.other,
      options: question.choices.map((choice, at) => ({ id: String(at), ...choice })),
    })) ?? [{ id: ANSWER, prompt: prompt.prompt, options: [], allowOther: true }],
  };
}

/** With choices, an answer to each question by their places; a computer that sent none takes one text. An empty text dismisses. */
function questionReply(prompt: Extract<RemoteHostPromptView, { kind: "question" }>, { outcome }: QuestionResponse): { text: string } | { answers: RemoteQuestionAnswers } {
  if (outcome.outcome !== "answered") return { text: "" };
  if (!prompt.questions) return { text: outcome.answers[0]?.freeText ?? "" };
  return { answers: outcome.answers.map(({ selectedOptionIds, freeText }) => ({ choices: selectedOptionIds.map(Number), ...(freeText?.trim() && { text: freeText }) })) };
}

/** What an agent on another computer asks this person in one of its chats, one request at a time, and how it is answered. */
export function useRemoteAsk(chatId: string) {
  const target = useMemo(() => parseRemoteScopedId(chatId), [chatId]);
  const prompts = useSyncExternalStore(watchRemotePrompts, () => (target && activeRemoteHostBridge()?.content(target.hostId)?.prompts) || NONE);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const prompt = target && Object.values(prompts).find(asked => asked.workspaceId === target.workspaceId && asked.chatId === target.id && !sending.has(asked.requestId));

  const answer = useCallback((asked: RemoteHostPromptView, response: { decision: "allow" | "deny" } | { optionId: string } | ReturnType<typeof questionReply>) => {
    if (!target) return;
    const { requestId, resolverEpoch, turnId, kind, workspaceId } = asked, { hostId } = target;
    setSending(current => new Set(current).add(requestId));
    const again = (description: string) => {
      setSending(current => new Set([...current].filter(id => id !== requestId)));
      toast.error("Couldn't send your answer", { description, id: `remote-answer-${requestId}` });
    };
    const texts = "decision" in response || "optionId" in response ? [] : "text" in response ? [response] : response.answers;
    if (texts.some(({ text = "" }) => text.length > MAX_ANSWER)) return again(`Keep it under ${MAX_ANSWER.toLocaleString("en")} characters.`);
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
  return useMemo(() => ({ prompt, answer }), [prompt, answer]);
}

export function RemoteApprovals({ chatId, surfaceActive, plan, ask: { prompt, answer } }: { chatId: string; surfaceActive: boolean; plan: string | null; ask: ReturnType<typeof useRemoteAsk> }) {
  const target = useMemo(() => parseRemoteScopedId(chatId), [chatId]);
  const permission = prompt?.kind === "permission" ? prompt : null, question = prompt?.kind === "question" ? prompt : null;
  const permissionRequest = useMemo(() => permission && remotePermissionRequest(chatId, permission), [chatId, permission]);
  const questionCard = useMemo(() => question && questionRequest(chatId, question), [chatId, question]);
  const disabledReason = useRemoteComputerOffline(target && remoteWorkspaceKey(target)) ? NOT_CONNECTED : undefined;
  // A hidden chat's card would still hear the keyboard.
  const card = !surfaceActive ? null : permission && plan !== null ? (
    <PlanReviewCard key={permission.requestId} planText={plan} onApprove={() => answer(permission, { decision: "allow" })} onReject={() => answer(permission, { decision: "deny" })} />
  ) : permission && permissionRequest ? (
    <PermissionCard key={permission.requestId} request={permissionRequest} disabledReason={disabledReason} onRespond={({ outcome }: RequestPermissionResponse) =>
      answer(permission, permission.options && outcome.outcome === "selected" ? { optionId: outcome.optionId } : { decision: outcome.outcome === "selected" && outcome.optionId === ALLOW ? "allow" : "deny" })} />
  ) : question && questionCard ? (
    <QuestionCard key={question.requestId} request={questionCard} disabledReason={disabledReason} onRespond={(response: QuestionResponse) => answer(question, questionReply(question, response))} />
  ) : null;
  return <>{card}<HandoutApproval chatId={chatId} active={surfaceActive && !card} disabledReason={disabledReason} /></>;
}
