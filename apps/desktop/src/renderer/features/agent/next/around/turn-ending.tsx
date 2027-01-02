import { memo, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Power } from "lucide-react";
import type { AgentTextMessage } from "@zeros/protocol/agent-messages";
import { agentProviderHas, AGENT_PROVIDERS, isAgentProviderId } from "@zeros/protocol/agent-providers";
import { parseRemoteScopedId, type RemoteWorkspaceTarget } from "@zeros/protocol/remote-host";
import { shellOpenUrl } from "../../../../platform/app";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../../../platform/bridge/cloud-workspace-key";
import type { RemoteInterruption } from "../../../../platform/bridge/remote-transcripts";
import { providerAuthRevision, subscribeProviderAuth } from "../../../../platform/provider-auth-state";
import { openReassignDialog } from "../../../../platform/reassign-dialog-signal";
import { cloudStartOperation } from "../../../../shell/cloud-workspace-stop";
import { cloudStartFailureReason } from "../../../../state/cloud-wake-rules";
import { cloudWorkspaceDocument, manageCloudWorkspace, subscribeCloudWorkspaces } from "../../../../state/cloud-workspace-catalog";
import { useOrganizationRoster } from "../../../../state/organization-roster";
import { useWorkspaceDispatch, useWorkspaceStore } from "../../../../state/workspace-store";
import { useComputerName, useSendThere } from "../../../remote-hosts/remote-interruption";
import { useRemoteAgentSignIn } from "../../../remote-hosts/use-machine-page";
import { requestProviderSettings } from "../../../settings/settings-navigation";
import { openClaudeTermsReview } from "../../claude-terms-review";
import { captureCloudFailureOwner, requestCloudProviderRecovery } from "../../cloud-failure-navigation";
import { agentFamily, displayModelLabel, resolveModelOption } from "../../model-catalog";
import { turnProducedWork } from "../../retry-agent-turn";
import { WORKSPACE_START_FAILED } from "../../turn-failure";
import { useLimitResume } from "../../use-limit-resume";
import { useWorkspaceAgents } from "../../workspace-agent-registry";
import { readEnding, type Ending, type EndingFacts } from "./ending-state";
import { EndingView, type EndingWays } from "./ending-view";
import { accountPage, type FailureContext, type FailureWords } from "./failure-words";

export interface TurnEndingProps extends EndingFacts {
  chatId: string;
  /** Its message, which Try again sends once more. */
  prompt?: AgentTextMessage | null;
  /** The agent of this chat now. */
  agentId: string | null | undefined;
  /** This chat is in front. */
  active: boolean;
  /** Somebody only reads here, or the chat is only a saved picture of itself. */
  reads: boolean;
  /** The computer it ran on stopped in the middle of it. */
  interruption?: RemoteInterruption;
  onRetry?: () => Promise<void>;
  onRetryNewChat?: () => Promise<void>;
  onCompactAndRetry?: () => Promise<void>;
  onStartNewSession?: () => void;
  onChooseModel?: () => void;
  onContinue?: (reason: "max_tokens" | "budget_exhausted") => void;
}

/** How an answer ended, when it didn't end well: above the box, as a card, or as one grey line once the chat went on. Nothing for a good end. */
export const TurnEnding = memo(function TurnEnding(props: TurnEndingProps) {
  const { turnId, folder, events, turn, last, live, retrying, failure, recoveryFailure, signIn, durablePrompt, receiptState, presentation, fallbackStopReason, chatId, agentId, interruption } = props;
  const agent = agentFamily(turn?.agentId ?? agentId ?? null) || turn?.agentId || agentId || "claude";
  const ending = useMemo(() => readEnding({ turnId, folder, events, turn, last, live, retrying, failure, recoveryFailure, signIn, durablePrompt, receiptState, presentation, fallbackStopReason }, agent),
    [turnId, folder, events, turn, last, live, retrying, failure, recoveryFailure, signIn, durablePrompt, receiptState, presentation, fallbackStopReason, agent]);
  // Only the last answer follows what goes on around it. An older one costs nothing.
  const remote = useMemo(() => parseRemoteScopedId(chatId), [chatId]);
  if (live || retrying) return null;
  if (remote && interruption) return <InterruptedThere {...props} agent={agent} target={remote} interruption={interruption} />;
  if (!ending) return null;
  const shared = { ...props, agent, ending, name: isAgentProviderId(agent) ? AGENT_PROVIDERS[agent].name : "The agent" };
  if (remote) return last ? <LastThere {...shared} target={remote} /> : <PastEnding {...shared} />;
  return (last || durablePrompt) && !props.reads ? <LastEnding {...shared} /> : <PastEnding {...shared} />;
});
type EndingProps = TurnEndingProps & { agent: string; name: string; ending: Ending };

/** The model of this chat as its menu names it. */
const useModelName = (chatId: string, agent: string, needed: boolean) => useWorkspaceStore((store) => {
  const model = needed ? store.chats.find((chat) => chat.id === chatId)?.model : undefined;
  return model ? displayModelLabel(agent, resolveModelOption(agent, model, null)?.label ?? model) : undefined;
});

function PastEnding({ chatId, turnId, folder, agent, name, ending }: EndingProps) {
  const model = useModelName(chatId, agent, true);
  return <EndingView id={turnId} last={false} ways={NO_WAYS} words={ending.words({ agent, name, model, cloud: isCloudWorkspace(folder ?? undefined) })} />;
}
const NO_WAYS: EndingWays = {};

/** What was tried last in a chat, so that the next failure can say "still", and doesn't offer the same way twice. */
const tried = new Map<string, { way: "again" | "compact"; outage: boolean; at: number }>();
const justTried = (chatId: string, way: "again" | "compact") => { const last = tried.get(chatId); return last?.way === way && Date.now() - last.at < 10 * 60_000 ? last : undefined; };

function LastEnding(props: EndingProps) {
  const { chatId, turnId, folder, events, agent, name, ending, active, last } = props, { failure } = ending;
  const cloud = isCloudWorkspace(folder ?? undefined), dispatch = useWorkspaceDispatch();
  const reason = failure?.cloud?.source === "provider" ? failure.cloud : undefined;
  const model = useModelName(chatId, agent, true), creator = useCreator(folder, reason?.loginRequiredFrom === "creator");
  const resume = useLimitResume(last ? chatId : "", failure?.limitResetsAt, last && !!props.onRetry);
  const session = useSignedInSince(turnId, agent, folder, active && last && (failure?.remedy === "sign-in" || !!failure?.ownAccount));
  const workspace = useWorkspaceState(folder);
  const worked = useMemo(() => turnProducedWork(events), [events]), [readTerms, setReadTerms] = useState(false);
  const startFailed = failure?.kind === WORKSPACE_START_FAILED;

  const openAgent = () => {
    const provider = reason?.provider ?? agent;
    session.asked();
    if (!cloud) requestProviderSettings(provider);
    else if (!folder || !agentProviderHas(provider, "cloud") || !requestCloudProviderRecovery(folder, provider, captureCloudFailureOwner(folder))) return;
    dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" });
  };
  const again = props.onRetry && (async () => {
    tried.set(chatId, { way: "again", outage: !!failure?.outage, at: Date.now() });
    await (startFailed ? startAndSend(folder, props.onRetry!) : props.onRetry!());
  });
  const context: FailureContext = {
    agent, name, model, cloud, creator, worked, mayReassign: workspace.mayReassign, signedIn: session.signedIn,
    again: justTried(chatId, "again")?.outage, goesOn: agent === "cursor" && !cloud && worked,
    resume: resume && { waiting: resume.waiting }, compacts: !!props.onCompactAndRetry && !justTried(chatId, "compact"),
    readTerms,
  };
  const words = ending.words(context);
  // Later messages went on. One that Cloud still keeps can be sent again from its line.
  if (!last) return <EndingView id={turnId} last={false} words={words} ways={failure && again ? { again } : NO_WAYS} />;
  const fresh = failure?.kind === "session-expired" ? props.onStartNewSession ?? props.onRetryNewChat : props.onRetryNewChat;
  const ways: EndingWays = {
    again: startFailed && workspace.failed && !workspace.canStart ? undefined : again,
    continue: ending.stop ? props.onContinue && (() => props.onContinue!(ending.stop!)) : again,
    "new-chat": fresh && (() => fresh()),
    compact: props.onCompactAndRetry && (async () => {
      await props.onCompactAndRetry!();
      tried.set(chatId, { way: "compact", outage: false, at: Date.now() });
    }),
    resume: resume?.start, "stop-waiting": resume?.cancel, model: props.onChooseModel, "sign-in": openAgent, settings: openAgent,
    account: () => { const page = accountPage(agent); if (page) return shellOpenUrl(page); },
    reassign: () => { const target = parseCloudWorkspaceKey(folder ?? undefined); if (target) openReassignDialog(target); },
    terms: async () => { await openClaudeTermsReview(opensTerminal(words) && folder ? "terminal" : "web", folder); setReadTerms(true); },
    connections: () => dispatch({ type: "SET_ACTIVE_PAGE", page: "customize" }),
  };
  return <EndingView id={turnId} last words={startFailed && workspace.why ? { ...words, details: workspace.why } : words} ways={ways} />;
}
const opensTerminal = (words: object) => [(words as FailureWords).main, (words as FailureWords).also].some((act) => act?.do === "terms" && act.label === "Open terminal");

/** The Cloud workspace of this chat, as far as an ending needs it. */
function useWorkspaceState(folder: string | null | undefined) {
  const target = useMemo(() => parseCloudWorkspaceKey(folder ?? undefined), [folder]);
  const read = () => (target ? cloudWorkspaceDocument(target) : undefined);
  const document = useSyncExternalStore(subscribeCloudWorkspaces, read, read), failed = document?.status === "failed" ? document : undefined;
  return { mayReassign: document?.sharing?.ownership?.canReassign === true, failed: !!failed, canStart: !!failed?.capabilities.canStart, why: failed && cloudStartFailureReason(failed) };
}
/** The workspace never started, so its message waits. Starting it sends the message once more. */
async function startAndSend(folder: string | null | undefined, send: () => Promise<void>) {
  const target = parseCloudWorkspaceKey(folder ?? undefined), failed = target ? cloudWorkspaceDocument(target) : undefined;
  if (!target || failed?.status !== "failed") return send();
  await manageCloudWorkspace(target, cloudStartOperation(failed));
  // Recovery may finish an interrupted stop first. A newer Stop by a person wins over this send.
  const now = cloudWorkspaceDocument(target);
  if (!now?.capabilities.canWrite || (now.personStoppedAt ?? null) !== (failed.personStoppedAt ?? null)) return;
  if (!["waking", "provisioning", "setting_up", "ready", "busy", "stopping"].includes(now.status)) throw new Error(now.error?.message ?? "Try again.");
  return send();
}
/** Who pays for the workspace and has to sign in. Null until their name is known. */
function useCreator(folder: string | null | undefined, needed: boolean): string | null {
  const target = needed ? parseCloudWorkspaceKey(folder ?? undefined) : null, read = () => (target ? cloudWorkspaceDocument(target)?.ownerUserId ?? null : null);
  const creator = useSyncExternalStore(subscribeCloudWorkspaces, read, read);
  const roster = useOrganizationRoster(creator ? target?.organizationId : null, !!creator);
  return roster?.find((member) => member.id === creator)?.name ?? null;
}

const never = () => () => {};
/** What the sign-in looked like when an answer stopped for it. It outlives the chat's own tab, because Settings is another page. */
const signedOut = new Map<string, { revision: number; seenOut: boolean; asked: boolean }>();
/** Whether somebody signed in since: it was seen signed out, or it changed after a click on Sign in. The list alone can be from before. */
function useSignedInSince(turnId: string, agent: string, folder: string | null | undefined, wanted: boolean) {
  const agents = useWorkspaceAgents(folder, wanted), subscribe = wanted ? subscribeProviderAuth : never;
  const revision = useSyncExternalStore(subscribe, providerAuthRevision, providerAuthRevision);
  const now = agents?.find((each) => each.id === agent)?.authenticated;
  useEffect(() => {
    if (!wanted) return;
    const seen = signedOut.get(turnId);
    if (!seen) signedOut.set(turnId, { revision, seenOut: now === false, asked: false });
    else if (now === false) seen.seenOut = true;
  }, [now, revision, turnId, wanted]);
  const seen = signedOut.get(turnId);
  return {
    signedIn: wanted && now === true && !!seen && (seen.seenOut || seen.asked && revision > seen.revision),
    asked: () => { signedOut.set(turnId, { revision: providerAuthRevision(), seenOut: signedOut.get(turnId)?.seenOut ?? false, asked: true }); },
  };
}
/** The last answer of a chat on another computer. What helps goes through the same queue as its box. */
function LastThere({ chatId, turnId, prompt, events, agent, name, ending, active, target }: EndingProps & { target: RemoteWorkspaceTarget }) {
  const send = useSendThere({ chatId, turnId, target, provider: agent, active }), signIn = useRemoteAgentSignIn(chatId, agent, active);
  const worked = useMemo(() => turnProducedWork(events), [events]), words = ending.words({ agent, name, worked });
  const ways: EndingWays = {
    ...(send ? { continue: () => send() } : {}),
    // Work that was begun goes on. The same message again would do it twice.
    ...(send && worked ? { again: () => send() }
      // Its files are over there already, and can't be sent a second time from here.
      : send && prompt?.text && !prompt.attachments?.length ? { again: () => send(prompt.text) } : {}),
    ...(signIn ? { "sign-in": signIn } : {}),
  };
  return <EndingView id={turnId} last={Object.keys(ways).length > 0} words={words} ways={ways} />;
}

function InterruptedThere({ chatId, turnId, agent, active, last, target, interruption }: TurnEndingProps & { agent: string; target: RemoteWorkspaceTarget; interruption: RemoteInterruption }) {
  const send = useSendThere({ chatId, turnId, target, provider: agent, active: active && last });
  const computer = useComputerName(target.hostId, active);
  const more = computer && interruption.startsWith("restart") ? `${computer} restarted` : undefined, past = { sign: Power, title: "Answer not finished", more };
  return <EndingView id={turnId} last={!!send} ways={send ? { continue: () => send() } : NO_WAYS}
    words={{ ...past, place: "box", main: { do: "continue", label: "Continue" }, past }} />;
}
