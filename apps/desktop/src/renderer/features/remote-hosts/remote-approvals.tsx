import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { remoteSomeFilesText, type RemotePublishRequest } from "@zeros/protocol/remote-github";
import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { parseRemoteScopedId, remoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { remoteAnswerText, REMOTE_QUESTION_LIMITS, type RemoteQuestionAnswers } from "@zeros/protocol/remote-questions";
import type { QuestionRequest, QuestionResponse, RequestPermissionRequest, RequestPermissionResponse } from "@/renderer/platform/bridge/agent-events";
import { activeRemoteHostBridge, watchRemotePrompts } from "@/renderer/platform/bridge/remote-host-bridge";
import type { RemoteHostPromptView } from "@/renderer/platform/bridge/remote-host-stream";
import type { RemotePrompt } from "@/renderer/platform/bridge/remote-transcripts";
import { GithubDeclined, panelFailure } from "@/renderer/platform/bridge/remote-unavailable";
import { expectRemotePullRequest } from "../../shell/pr/remote-pull-request";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import { FarAsk } from "../agent/next/asks/far-ask";
import { sayOver } from "../agent/next/asks/say-over";
import { PermissionCard } from "../agent/permission-card";
import { PlanReviewCard } from "../agent/plan-review-card";
import { QuestionCard } from "../agent/question-card";
import { readPlan } from "../agent/renderers/plan-body";
import { useSessionsStore } from "../agent/sessions-store";
import { twoSides } from "../agent/two-sides";
import type { ChatThread } from "../../state/store";
import { HandoutApproval } from "./handout-approval";
import { NOT_CONNECTED } from "./remote-chat-words";
import { useRemoteComputerOffline } from "./remote-computer-expired";
import { askedPlan } from "./remote-plan";

const NONE: Readonly<Record<string, RemoteHostPromptView>> = {};
/** The longest answer a host takes. */
const MAX_ANSWER = REMOTE_QUESTION_LIMITS.answer;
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

/** The finished plan that this asks about, as it stands in the chat, or null (see remote-plan.ts). */
export function useAskedPlan({ id, agentId }: Pick<ChatThread, "id" | "agentId">, prompt: RemoteHostPromptView | null | undefined): string | null {
  return useSessionsStore(state => readPlan(askedPlan(agentId, prompt, state.sessions[id]?.messages ?? [])?.rawInput));
}

/** Whether that computer stops the agent when nobody answers in time. It does for a turn that a device opened. What its own person
 * started there waits on, and a computer that doesn't say who opened it may mean either. */
function useStopsUnanswered(chatId: string, turnId: string | undefined): boolean {
  return useSessionsStore(state => {
    const chat = turnId === undefined ? undefined : state.sessions[chatId];
    const opens = (message: AgentMessage): message is RemotePrompt => message.turnId === turnId && message.kind === "text" && message.role === "user" && !message.steeredTurnId;
    // A long turn's prompt stands beside the window.
    const opened = chat?.messages.find(opens) ?? (chat?.leadingPrompt && opens(chat.leadingPrompt) ? chat.leadingPrompt : undefined);
    return !!(opened?.sender || opened?.fromDevice);
  });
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

/** What became of an answer. `why`: that computer's reason, when it couldn't open a pull request. */
export type AnswerBecame = "taken" | "over" | "again" | "offline" | "declined" | { why: string };
type RemoteResponse = { decision: "allow" | "deny" } | { optionId: string } | ReturnType<typeof questionReply>;
async function sendAnswer(target: NonNullable<ReturnType<typeof parseRemoteScopedId>>, asked: RemoteHostPromptView, response: RemoteResponse): Promise<AnswerBecame> {
  const { requestId, resolverEpoch, turnId, kind, workspaceId } = asked, { hostId } = target, publishes = asked.kind === "permission" && !!asked.publish;
  const result = await activeRemoteHostBridge()?.answer(hostId, { destination: { hostId, workspaceId }, requestId, resolverEpoch, turnId, kind } as never, response).catch(() => undefined);
  if (!result) return "offline";
  if (result.ok) {
    if (publishes && "decision" in response && response.decision === "allow") expectRemotePullRequest(remoteWorkspaceKey(target));
    return "taken";
  }
  if (OVER.has(result.reason ?? "")) return "over";
  if (!publishes) return "again";
  const failure = panelFailure(result.reason ?? "");
  return failure instanceof GithubDeclined ? "declined" : { why: failure.message };
}

const hasNoteField = (asked: RemoteHostPromptView) =>
  asked.kind === "question" && asked.questions?.some(question => question.other && question.choices.length);

/** What an agent on another computer asks this person in one of its chats, one request at a time, and how it is answered. */
export function useRemoteAsk(chatId: string) {
  const target = useMemo(() => parseRemoteScopedId(chatId), [chatId]);
  const prompts = useSyncExternalStore(watchRemotePrompts, () => (target && activeRemoteHostBridge()?.content(target.hostId)?.prompts) || NONE);
  const [sending, setSending] = useState<ReadonlySet<string>>(new Set());
  const [pendingNote, setPendingNote] = useState<string>();
  const showAgain = useCallback((requestId: string) => setSending(current => new Set([...current].filter(id => id !== requestId))), []);
  const prompt = target && Object.values(prompts).find(asked => asked.workspaceId === target.workspaceId && asked.chatId === target.id && !sending.has(asked.requestId));

  /** Says whether that computer took it. Everything else is said here. */
  const answer = useCallback(async (asked: RemoteHostPromptView, response: RemoteResponse): Promise<boolean> => {
    if (!target) return false;
    const { requestId } = asked;
    if (pendingNote === requestId) return false;
    const again = (description: string) => {
      showAgain(requestId);
      toast.error("Couldn't send your answer", { description, id: `remote-answer-${requestId}` });
      return false;
    };
    const questions = asked.kind === "question" ? asked.questions : undefined;
    const tooLong = "text" in response ? response.text.length > MAX_ANSWER :
      "answers" in response && response.answers.some((answer, i) => {
        const question = questions?.[i];
        return (question ? remoteAnswerText(question, answer).length : answer.text?.length ?? 0) > MAX_ANSWER;
      });
    if (tooLong) return again(`Keep it under ${MAX_ANSWER.toLocaleString("en")} characters.`);
    // Keep the draft mounted until an acknowledgement so a retry has the same picks and words.
    const keepDraft = hasNoteField(asked);
    const hide = () => setSending(current => new Set(current).add(requestId));
    if (keepDraft) setPendingNote(requestId);
    else hide();
    return sendAnswer(target, asked, response).then(became => {
      if (became === "taken") {
        if (keepDraft) hide();
        return true;
      }
      // Whatever became of it is in the chat, from the host itself.
      if (became === "over") toast.info("That request is no longer waiting.", { id: `remote-answer-${requestId}` });
      // Declined in the question about GitHub: the card is back, and says enough.
      else if (became === "declined") showAgain(requestId);
      else again(became === "offline" ? NOT_CONNECTED : became === "again" ? "The other computer couldn't confirm your answer. Try again." : became.why);
      return false;
    }).finally(() => {
      if (keepDraft) setPendingNote(current => current === requestId ? undefined : current);
    });
  }, [pendingNote, showAgain, target]);
  /** The same for a card that stays until it's settled, and says by itself what went wrong. */
  const give = useCallback(async (asked: RemoteHostPromptView, response: RemoteResponse): Promise<AnswerBecame> => {
    if (!target) return "offline";
    const became = await sendAnswer(target, asked, response);
    if (became === "taken" || became === "over") setSending(current => new Set(current).add(asked.requestId));
    if (became === "over") sayOver(asked.requestId);
    return became;
  }, [target]);
  const stopAt = useCallback(async (asked: RemoteHostPromptView, stop: () => Promise<boolean>) => {
    const { requestId } = asked;
    if (pendingNote === requestId) return;
    if (hasNoteField(asked)) {
      setPendingNote(requestId);
      const stopped = await stop();
      setPendingNote(current => current === requestId ? undefined : current);
      if (stopped) setSending(current => new Set(current).add(requestId));
      return;
    }
    setSending(current => new Set(current).add(requestId));
    if (!await stop()) showAgain(requestId);
  }, [pendingNote, showAgain]);
  const waiting = !target || prompt?.kind !== "permission" ? 1 : Object.values(prompts).filter(({ kind, workspaceId, chatId, requestId }) => kind === "permission" && workspaceId === target.workspaceId && chatId === target.id && !sending.has(requestId)).length;
  return useMemo(() => ({ prompt, waiting, answer, give, stopAt, pendingNote }), [prompt, waiting, answer, give, stopAt, pendingNote]);
}

type PermissionPrompt = Extract<RemoteHostPromptView, { kind: "permission" }>;
export interface FarPermissionAsked {
  chatId: string;
  prompt: PermissionPrompt;
  request: RequestPermissionRequest;
  /** How many wait, this one included. */
  waiting: number;
  disabledReason?: string;
  agentName: string;
  /** Sends a text once the request is gone. */
  onSay: (text: string) => void;
  answer: ReturnType<typeof useRemoteAsk>["answer"];
  give: ReturnType<typeof useRemoteAsk>["give"];
}
const PermissionToday = ({ prompt, request, disabledReason, answer }: FarPermissionAsked) => (
  <PermissionCard permissionId={prompt.requestId} compactCommand request={request} expiryStops={!prompt.publish} disabledReason={disabledReason} onRespond={({ outcome }: RequestPermissionResponse) => void
    answer(prompt, prompt.options && outcome.outcome === "selected" ? { optionId: outcome.optionId } : { decision: outcome.outcome === "selected" && outcome.optionId === ALLOW ? "allow" : "deny" })} />
);
const PermissionThere = twoSides(PermissionToday, FarAsk);

/** `onNote`: approves the plan and takes along what is written in the message box. `stop`: the box's own Stop, while it has one; says whether it worked. */
export function RemoteApprovals({ chatId, surfaceActive, agentName = "the agent", plan, onNote, onSay = () => {}, stop, ask: { prompt, waiting, answer, give, stopAt, pendingNote } }: { chatId: string; surfaceActive: boolean; agentName?: string; plan: string | null; onNote?: () => void; onSay?: (text: string) => void; stop?: () => Promise<boolean>; ask: ReturnType<typeof useRemoteAsk> }) {
  const target = useMemo(() => parseRemoteScopedId(chatId), [chatId]);
  const permission = prompt?.kind === "permission" ? prompt : null, question = prompt?.kind === "question" ? prompt : null;
  const stops = useStopsUnanswered(chatId, prompt?.turnId), expiresAt = stops ? permission?.expiresAt : undefined;
  const permissionRequest = useMemo(() => permission && { ...remotePermissionRequest(chatId, permission), ...(expiresAt !== undefined && { expiresAt }) }, [chatId, expiresAt, permission]);
  const questionCard = useMemo(() => question && questionRequest(chatId, question), [chatId, question]);
  const disabledReason = useRemoteComputerOffline(target && remoteWorkspaceKey(target)) ? NOT_CONNECTED : undefined;
  // A hidden chat's card would still hear the keyboard.
  const card = !surfaceActive ? null : permission && plan !== null ? (
    <PlanReviewCard key={permission.requestId} planText={plan} expiresAt={expiresAt} withNote={!!onNote} onApprove={onNote ?? (() => void answer(permission, { decision: "allow" }))} onReject={() => void answer(permission, { decision: "deny" })} />
  ) : permission && permissionRequest ? (
    <PermissionThere key={permission.requestId} chatId={chatId} prompt={permission} request={permissionRequest} waiting={waiting} disabledReason={disabledReason} agentName={agentName} onSay={onSay} answer={answer} give={give} />
  ) : question && questionCard ? (
    <div className="contents" {...(pendingNote === question.requestId ? { inert: "" } : {})}>
      <QuestionCard key={question.requestId} request={questionCard} expiryStops={stops} disabledReason={disabledReason} onStop={stop && (() => void stopAt(question, stop))} onRespond={(response: QuestionResponse) => void answer(question, questionReply(question, response))} />
    </div>
  ) : null;
  return <>{card}<HandoutApproval chatId={chatId} active={surfaceActive && !card} disabledReason={disabledReason} agentName={agentName} onSay={onSay} /></>;
}
