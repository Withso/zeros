import { workspaceWork } from "../../state/create-draft-notes";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BotOff } from "lucide-react";
import { bareInlineSlashCommand } from "@zeros/protocol/builtin-commands";
import { parseRemoteScopedId, parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { ATTACHMENT_LIMITS, draftFiles, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { copyToClipboard } from "@/renderer/shared/lib/clipboard";
import { useLatestCallback } from "@/renderer/shared/lib/use-latest-callback";
import { TooltipProvider } from "@/renderer/shared/ui/primitives";
import { toast } from "@/renderer/shared/ui/primitives/elements";
import type { RemoteDraft } from "../../platform/bridge/remote-chat-drafts";
import type { RemoteChoiceChange, RemoteQueuedMessage, RemoteQueueView, SentChoice, WholeMessage } from "../../platform/bridge/remote-chat-queues";
import { messageFile, withFiles } from "../../platform/bridge/remote-message-files";
import { workOverWords, type RemotePrompt } from "../../platform/bridge/remote-transcripts";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { ComposerReplacementBar } from "../../shell/composer-replacement-bar";
import { usePaneComposerCollapsed } from "../../shell/conversation/pane-portal-store";
import { isButtonRequest } from "../../shell/pr/pr-action-prompts";
import { chooseForNewRemoteChat, isNewRemoteChat, useIsNewRemoteChat, useNewRemotePicks } from "../../state/remote-new-chats";
import { useActiveChatId, type ChatThread } from "../../state/store";
import { useWorkspaceDispatch } from "../../state/workspace-store";
import { useMyUserId } from "../../platform/team-sharing-state";
import { askPillAgentName } from "../agent/ask-pill-label";
import type { ChatBoxPlace } from "../agent/chat-box";
import { ChatBox } from "../agent/chat-places";
import type { ComposerAttachment } from "../agent/composer-attachments";
import { useComposerEditor, type ComposerSerialized } from "../agent/composer-editor";
import { textFileAttachment } from "../agent/composer-editor/attachment-io";
import { appendComposerContent } from "../agent/harness-switch";
import { AskDeskContext, boxSend, boxWords, createAskDesk, useAskDeskBox, useAskDeskView } from "../agent/next/asks/ask-desk";
import { textToDoc } from "../agent/composer-editor/serialize";
import { composerCardDock, composerOwnsFocus } from "../agent/composer-focus";
import { ModelPill, PermissionToggle } from "../agent/composer-pills";
import { FOLLOW_UP_COMPOSER_PLACEHOLDER } from "../agent/composer-placeholder";
import { composerSendButton, composerSubmitState } from "../agent/composer-submit-action";
import { permissionModeShowsFrame } from "../agent/model-catalog";
import { chatAttachmentName, replyMessage, replySendBlocker } from "../agent/chat-selection";
import { canSwitchPristineChat } from "../agent/pristine-chat";
import { ownPrompts, usePromptRecall, type PromptRecall } from "../agent/prompt-recall";
import { QueuedMessagesCard, type QueuedRowAction } from "../agent/queued-messages-card";
import { useOptionalAgentSessions } from "../agent/sessions-hooks";
import { useSessionsStore } from "../agent/sessions-store";
import { presentLeadingPrompt } from "../agent/transcript-leading-prompt";
import type { AgentTextMessage } from "../agent/use-agent-session";
import { useAttachFilesShortcut } from "../agent/use-attach-files-shortcut";
import { useComposerKeyboard, useStopTurnKeys } from "../agent/use-composer-keyboard";
import { useQueuedEdit, useQueueRows, type QueueActions } from "../agent/use-queued-edit";
import { useInternalFeatureActive } from "../settings/internal-features";
import { useSendKeyNames } from "../settings/send-key";
import { useMayRunAgents } from "./adds-to-chat";
import { agentForNewChat, startChoice, startRemoteChat, readyAgents } from "./new-remote-chat";
import { useHandoutAsks } from "./handouts";
import { agentNeedsHelp, configuredModel, currentRemoteMode, type ModelChange, noAgentReady, offeredAgents, offeredCatalog, pickedModel, sentChoice, shownModel, signInFirst, useAgentsAskedAgain, useOwnModels, useRemoteAgents, waitsForAgent } from "./offered-agents";
import { RemoteApprovals, useAskedPlan, useRemoteAsk } from "./remote-approvals";
import { useRemoteBoxDeliveries } from "./remote-box-deliveries";
import { boxContent, boxFiles, sentFiles, takeAway } from "./remote-box-files";
import { AGENT_WROTE, CONNECTING, firstWaits, NOT_CONNECTED, pausedLabel, refusalText, senderLabel, TOO_LONG, waitingHere } from "./remote-chat-words";
import { remoteBox } from "./letters-only";
import { remotePromptFits } from "./remote-create";
import { recallSources } from "./remote-file-sources";
import { useRemoteMachines } from "./remote-workspaces-sync";
import { useMachinePage, useManagesAgents } from "./use-machine-page";
import { useRemoteChatAgent } from "./use-remote-chat-agent";
import { boxInHand, goesOnFrom, sendFromBox, sendingFrom, subscribeSends, type SendingBox } from "./box-sends";
import { useTakesFiles } from "./use-takes-files";
import { shownModes } from "./offered-agents";

type Chat = Pick<ChatThread, "id" | "folder" | "agentId" | "title" | "sessionId" | "providerBinding">;

const EMPTY: RemoteQueueView = { messages: [], failed: [], paused: null, pausedHere: false, turnId: null };
const NOTHING = () => {};
const PROGRAM_POLL_MS = 5_000;
/** The Design canvas is for this Mac's chats and Cloud's. */
const NO_CANVAS = { current: null };
const ONLY_DELETE = (): readonly QueuedRowAction[] => ["delete"];

const row = ({ operationId, text, files, state, joins }: Pick<RemoteQueuedMessage, "operationId" | "text" | "files" | "joins"> & { state?: RemoteQueuedMessage["state"] }): AgentTextMessage => withFiles({
  id: operationId, kind: "text", role: "user", text, ...workOverWords(text), createdAt: 0, queued: true,
  ...(joins ? { queuedDelivery: "sending" as const } : state === "uncertain" ? { queuedDelivery: "unconfirmed" as const } : {}),
}, files);

/** Someone else's message is theirs to change. One that this person sent from another device is theirs here too. How an agent's work
 * elsewhere ended stands in its own words. */
function actionsFor({ sender, state, held, text, joins }: RemoteQueuedMessage, me: string | null, { can = [], turnId }: Pick<RemoteQueueView, "can" | "turnId">): readonly QueuedRowAction[] {
  if ((sender && !(me && sender.accountId === me)) || state === "starting") return [];
  // Its button stays and says so. Stop ends the turn, and then it keeps its place.
  if (joins) return ["send"];
  if (state === "unsent") return held ? ["delete"] : ["edit", "delete"];
  if (state === "uncertain") return ["delete", "send"];
  if (workOverWords(text)) return ["delete"];
  return [...(can.includes("change") ? ["edit" as const] : []), "delete", ...(can.includes("steer") && turnId ? ["send" as const] : [])];
}

/**
 * What another computer answers the message box of one of its chats with, and
 * above it what came back. Every message is saved on this device first, so one
 * can be written, changed or taken back without a connection.
 */
export function RemoteChatDock({ chat, surfaceActive, paneId = null }: { chat: Chat; surfaceActive: boolean; paneId?: string | null }) {
  const { id: chatId, agentId } = chat;
  const bridge = useSyncExternalStore(onRemoteRouterChange, activeRemoteHostBridge, () => null);
  const queues = bridge?.queues;
  const hostId = parseRemoteScopedId(chatId)?.hostId ?? "";
  const connected = useSyncExternalStore(onRemoteRouterChange, () => bridge?.connected(chatId) ?? false, () => false);
  const machine = useRemoteMachines().find(row => row.hostId === hostId);
  const isNew = useIsNewRemoteChat(chatId);
  const live = useSyncExternalStore(
    useCallback(listener => surfaceActive && queues && !isNew ? queues.subscribe(chatId, listener) : NOTHING, [chatId, isNew, queues, surfaceActive]),
    () => queues?.view(chatId), () => undefined,
  );
  // While this chat is hidden nothing is read. It comes back as it was left.
  const last = useRef<RemoteQueueView | undefined>(undefined);
  if (live) last.current = live;
  const queued = live ?? last.current ?? EMPTY;
  // One that starts leaves here in the same moment its row is in the chat.
  const landed = useSessionsStore(state => queued.messages.filter(({ operationId, state: at }) => at === "starting" &&
    state.sessions[chatId]?.messages.some(row => row.id === operationId || (row as RemotePrompt).sender?.operationId === operationId))
    .map(message => message.operationId).join());
  const view = useMemo(() => landed ? { ...queued, messages: queued.messages.filter(message => !landed.split(",").includes(message.operationId)) } : queued, [landed, queued]);
  const host = bridge?.host(hostId)?.name ?? "that computer";
  const mayRun = useMayRunAgents(bridge, parseRemoteWorkspaceKey(chat.folder));

  const [returnedCollapsed, setReturnedCollapsed] = useState(false);
  const starting = useSyncExternalStore(subscribeSends, () => sendingFrom(chatId) ?? false, () => false);
  const rowsState = useQueueRows(), { selectedRef, editingRef, keysRef, editingId, setSelectedId, copiedId, setCopiedId } = rowsState;
  const dockRef = useRef<HTMLDivElement>(null), cardRef = useRef<HTMLDivElement>(null), askLabelRef = useRef<HTMLSpanElement>(null), askPillRef = useRef<HTMLButtonElement>(null);

  const { messages, failed, turnId } = view, me = useMyUserId(), waits = useMemo(() => ({ can: view.can, turnId: view.turnId }), [view.can, view.turnId]);
  const rows = useMemo(() => messages.map(row), [messages]);
  const changeable = useMemo(() => rows.filter((_, at) => mayRun && actionsFor(messages[at]!, me, waits).includes("edit")), [mayRun, me, messages, rows, waits]);
  const returned = useMemo(() => failed.map(message => row(message)), [failed]);
  const named = useCallback((id: string) => messages.find(message => message.operationId === id), [messages]);
  const actionsOf = useCallback((id: string) => {
    const message = named(id);
    // Without the box there is nowhere to change one, and nobody to send it to.
    return message ? actionsFor(message, me, waits).filter(action => mayRun || action === "delete") : [];
  }, [mayRun, me, named, waits]);
  const senderOf = useCallback((id: string) => {
    const message = named(id);
    return message ? senderLabel(message) : "";
  }, [named]);

  // The host gives a chat nobody named no title.
  const started = useSessionsStore(state => !canSwitchPristineChat({ ...chat, title: chat.title || "Untitled" }, state.sessions[chatId])) || messages.length > 0;
  const dispatch = useWorkspaceDispatch(), sessions = useOptionalAgentSessions();
  const picks = useNewRemotePicks(chatId), own = useOwnModels();
  // Until this device has read the chat's messages, as its computer had it last.
  const had = isNew ? undefined : queued === EMPTY ? queues?.choice(chatId) : view.choice;
  // After the app's start only the message is known, and no longer why it came back.
  const agentRefused = failed.length > 0 && (view.problem === undefined || view.problem === "agent-unavailable");
  const agents = useRemoteAgents(surfaceActive && (isNew || had || agentRefused) ? hostId : null);
  useAgentsAskedAgain(hostId, surfaceActive && (isNew || agentRefused));
  const ready = useMemo(() => readyAgents(agents), [agents]), manages = useManagesAgents(isNew ? hostId : null, surfaceActive);
  const agent = isNew ? agentForNewChat(ready, agentId) : agents?.agents.find(row => row.provider === agentId) ?? null;
  // A new chat follows this person's own defaults until its first message.
  const choice = useMemo(() => {
    void own;
    return !isNew ? had : agent ? startChoice(agent, picks) : undefined;
  }, [agent, had, isNew, own, picks]);
  const choose = useCallback((change: RemoteChoiceChange) => void queues?.choose(chatId, change)
    .catch(error => toast.error(refusalText(error instanceof RemoteRefusedError ? error.reason : undefined, host))), [chatId, host, queues]);

  /** `notOwned`: what it means there that this isn't one's own. `silent`: said by somebody else. */
  const attempt = async (work: () => Promise<unknown> | undefined, { notOwned, silent }: { notOwned?: string; silent?: string } = {}): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      const reason = error instanceof RemoteRefusedError ? error.reason : undefined;
      if (!silent || reason !== silent) toast.error(reason === "turn-not-owned" && notOwned || refusalText(reason, host));
      return false;
    }
  };

  const provider = agent?.provider ?? agentId ?? "";
  const compact = useLatestCallback(() => void attempt(() => bridge?.chatAgents.compact(chatId)));
  const there = useRemoteChatAgent({ bridge, chatId, provider, isNew, active: surfaceActive, connected, editing: editingId !== null, onCompact: compact });
  /** Compacting is no message: the computer does it by itself. False where it's one there. */
  const compactInstead = () => {
    if (!there.compacts) return false;
    if (there.canCompact) compact();
    else toast.info("Nothing to compact right now.");
    return true;
  };

  const takesFiles = useTakesFiles(bridge, hostId, surfaceActive && connected);
  const cycle = useRef<(() => boolean) | null>(null), submitRef = useRef(NOTHING), draftRef = useRef(NOTHING), recallRef = useRef<PromptRecall | null>(null);
  /** The chat was left while its message goes, and is opened again. */
  const [before] = useState(() => boxInHand(chatId));
  // What is asked here takes the box while it is open. Below, `composer` is the person's own draft, wherever it stands then.
  const [askDesk] = useState(createAskDesk), deskView = useAskDeskView(askDesk), boxAsk = deskView.asked, nextLook = useInternalFeatureActive("agentChat");
  const editorApi = useComposerEditor({
    agentId: provider, agentName: null, agentSupportsImage: false, modelId: null, cwd: chat.folder, originUrl: null, availableCommands: there.commands, offersCommand: there.offersCommand,
    attachmentImagesActive: surfaceActive, ...remoteBox(takesFiles),
    // A waiting message may still name what is taken out of it here. Saving it settles that.
    onAttachmentsRemoved: files => { if (!editingRef.current) for (const file of files) takeAway(chat.folder, messageFile(file).attachmentId, chatId); },
    placeholder: boxWords(deskView) ?? (started ? FOLLOW_UP_COMPOSER_PLACEHOLDER : "What do you want to work on?"),
    onSubmit: () => submitRef.current(),
    onSlashCommand: name => !askDesk.owns() && !editingRef.current && name === "compact" && compactInstead(),
    onOpenRow: () => !askDesk.owns() && keysRef.current.openRow(),
    onEscape: () => !askDesk.owns() && keysRef.current.escape(),
    onModEnter: () => !askDesk.owns() && keysRef.current.modEnter(),
    onArrowUp: () => !askDesk.owns() && (keysRef.current.arrowUp() || !!recallRef.current?.older()),
    onArrowDown: () => !askDesk.owns() && (keysRef.current.arrowDown() || !!recallRef.current?.newer()),
    onDeleteKey: () => !askDesk.owns() && keysRef.current.deleteKey(),
    onMoveUp: () => !askDesk.owns() && keysRef.current.move(-1),
    onMoveDown: () => !askDesk.owns() && keysRef.current.move(1),
    onCopy: () => !askDesk.owns() && keysRef.current.copy(),
    onShiftTab: () => cycle.current?.() ?? false,
    onChange: () => {
      if (askDesk.typed() || editingRef.current) return;
      if (selectedRef.current) setSelectedId(null);
      draftRef.current();
    },
    initialContent: useRef(before ?? boxContent(queues?.drafts.get(chatId)?.text ?? "", queues?.drafts.get(chatId)?.files)).current,
  });
  const ownDraft = useAskDeskBox(askDesk, editorApi, () => { if (!editingRef.current) draftRef.current(); }), composer = { ...editorApi, ...ownDraft };
  /** The chat's draft as this box had it last. */
  const mine = useRef<RemoteDraft | undefined>(undefined);
  /** What an earlier start left came while a waiting message is in the box. */
  const late = useRef(false);
  /** `front`: what stands in the draft before the box's own, and isn't in the box yet. */
  const keep = (typed: ComposerSerialized | null, front?: Required<RemoteDraft>) => {
    const text = !typed || typed.isEmpty ? "" : typed.displayText, before = front?.files ?? [], own = boxFiles(typed?.attachments ?? []), files = [...before, ...draftFiles(own, ATTACHMENT_LIMITS.perMessage - before.length)];
    queues?.drafts.set(chatId, [front?.text, text].filter(Boolean).join("\n\n"), files);
    mine.current = front ? { text, files: own.filter(file => files.includes(file)) } : queues?.drafts.get(chatId);
  };
  /** What came late, without the box's own behind it. */
  const cameLate = (): Required<RemoteDraft> | undefined => {
    const draft = queues?.drafts.get(chatId), { text = "", files = [] } = mine.current ?? {};
    if (!late.current || !draft) return undefined;
    const came = draft.text.slice(0, draft.text.length - text.length);
    return { text: text ? came.replace(/\n\n$/, "") : came, files: draft.files?.slice(0, draft.files.length - files.length) ?? [] };
  };
  // What is typed is kept while this chat isn't shown. A waiting message in the box is no draft, nor is an old one that only shows there.
  draftRef.current = () => {
    const typed = composer.serialize();
    if (typed && !editingRef.current && !late.current && !recallRef.current?.shown()) keep(typed);
  };
  const showEarlier = useLatestCallback(() => {
    const draft = queues?.drafts.get(chatId), typed = composer.serialize(), said = ({ text, files }: { text?: string; files?: readonly MessageFile[] }) => JSON.stringify([text, files ?? []]);
    if (editingRef.current) return void (late.current = draft !== mine.current);
    if (draft && said(draft) !== said({ text: typed?.displayText, files: boxFiles(typed?.attachments ?? []) })) composer.setContent(boxContent(draft.text, draft.files));
    mine.current = draft;
  });
  /** Once the chat is left, an earlier start's draft can come or somebody else sign in. An old message that only shows is no draft. */
  const holdsDraft = () => !recallRef.current?.shown() && queues?.drafts.get(chatId) === mine.current;
  const hands = useLatestCallback(() => {
    const front = cameLate(), own = front || holdsDraft() ? composer.sentBox() : undefined;
    return own && front ? { ...appendComposerContent(boxContent(front.text, front.files), [own]), sent: own.sent } : own;
  });
  const ends = useLatestCallback((went: boolean) => {
    const front = cameLate(), out = went && (front || holdsDraft()) ? composer.takeOutSent() : undefined;
    if (out) keep(out.left, front);
    composer.unfollowSent();
  });
  /** The box holds the person's draft again. What came late stands in front of it. */
  const draftBack = () => {
    const front = cameLate(), typed = composer.serialize();
    if (front && typed) composer.setContent(appendComposerContent(boxContent(front.text, front.files), typed.isEmpty ? [] : [typed]));
    late.current = false;
    draftRef.current();
  };
  const box = useMemo<SendingBox>(() => ({ hands, ends }), [hands, ends]);
  const { editor, followSent } = composer;
  useEffect(() => { if (editor && goesOnFrom(chatId, box) && before) followSent(before); }, [before, box, chatId, editor, followSent]);
  useEffect(() => draftRef.current(), [queues, composer.editor]);
  useEffect(() => {
    let shown = true;
    // What was left in the box when the app was last quit.
    void queues?.drafts.load(chatId).then(() => { if (shown) showEarlier(); }, NOTHING);
    return () => { shown = false; };
  }, [chatId, composer.editor, queues, showEarlier]);
  // Edit puts these into the box at once.
  useEffect(() => { void recallSources(bridge?.attachments, parseRemoteWorkspaceKey(chat.folder), [...messages, ...failed].flatMap(message => message.files ?? [])); }, [bridge, chat.folder, failed, messages]);

  const ask = useRemoteAsk(chatId), plan = useAskedPlan(chat, ask.prompt);
  useEffect(() => { if (surfaceActive && connected) askDesk.strays(chatId); }, [askDesk, chatId, connected, surfaceActive]);
  const clear = () => { composer.clear(); draftRef.current(); };
  /** A plan that waits is answered first, as on this Mac: a message refuses it, and "Approve" takes along what is written. */
  const submit = async (decision: "allow" | "deny" = "deny") => {
    if (sendingFrom(chatId) !== undefined) return;
    while (composer.hasPendingAttachmentReads()) await composer.waitForAttachmentReads();
    const typed = composer.serialize();
    if (sendingFrom(chatId) !== undefined || !typed || typed.isEmpty) return;
    // Beside a file the box leaves a space.
    const text = typed.attachments.length ? typed.displayText.trim() : typed.displayText;
    // Right after the app's start. What was typed stays in the box.
    if (!queues) return void toast.info(CONNECTING);
    if (bareInlineSlashCommand(provider, text, typed.attachments.length > 0) === "compact" && compactInstead()) return there.canCompact ? clear() : undefined;
    if (!remotePromptFits(text)) return void toast.error(TOO_LONG);
    if (isNew && !connected) return void toast.info(firstWaits(host, machine));
    if (isNew && !agent) return;
    composer.followSent();
    await dispatchMessage(text, typed.attachments, decision);
  };
  const dispatchMessage = async (text: string, attachments: readonly ComposerAttachment[], decision: "allow" | "deny"): Promise<boolean> => {
    if (!queues) return false;
    return sendFromBox(queues.drafts, chatId, isNew || !!attachments.length, async () => {
      // A plan is only answered once the message can go, so its files go first.
      const files = await sentFiles(chat.folder, attachments, { there: plan !== null });
      const answered = !!files && (plan === null || !ask.prompt || await ask.answer(ask.prompt, { decision }));
      return answered && attempt(async () => {
        if (agent && isNewRemoteChat(chatId)) {
          await startRemoteChat(chat, agent, text, dispatch);
          void sessions?.hydrateChat(chatId).catch(NOTHING);
        }
        const { modeId, ...rest }: Partial<SentChoice> = choice ? sentChoice(agent, choice) : {};
        // With its plan approved the chat has left Plan there, for a mode that this window may not have heard of yet.
        const left = plan !== null && decision === "allow";
        await queues.act(chatId, { do: "save", operationId: crypto.randomUUID(), text, ...(files.length && { files }), ...rest, ...(modeId !== undefined && !left && { modeId }) });
        workspaceWork(chat.folder);
      });
    }, box);
  };
  /** What was said with a No, as a message of its own. Where the agent takes one while it works, it gets this one at once. */
  const say = useLatestCallback(async (text: string) => {
    const operationId = crypto.randomUUID();
    if (!queues || !await attempt(() => queues.act(chatId, { do: "save", operationId, text, ...(choice && sentChoice(agent, choice)) }))) return askDesk.back({ json: textToDoc(text), attachments: [] });
    const now = queues.view(chatId);
    if (now?.turnId && now.can?.includes("steer") && now.messages.some(message => message.operationId === operationId && message.state === "waiting")) await attempt(() => queues.act(chatId, { do: "steer", operationId, turnId: now.turnId! }), { notOwned: AGENT_WROTE });
  });
  /** "Send immediately" of a reply to words in the chat. It waits for what the agent asked first, as on this Mac. */
  const reply = async (quote: string, words: string): Promise<boolean> => {
    if (!queues) return toast.info(CONNECTING), false;
    const blocker = replySendBlocker({ sendInFlight: sendingFrom(chatId) !== undefined, provisioning: false, permission: ask.prompt && plan === null ? "hold" : "send" });
    if (blocker) return toast.info(blocker.title, { description: blocker.description }), false;
    const { text, attachQuote } = replyMessage(quote, words);
    if (!remotePromptFits(text)) return toast.error(TOO_LONG), false;
    return dispatchMessage(text, attachQuote ? [textFileAttachment(chatAttachmentName("selection"), quote, undefined, true)] : [], "deny");
  };
  useRemoteBoxDeliveries({ chatId, composer: editorApi, open: surfaceActive && mayRun, takesFiles, reply });
  /** The message that its computer keeps back while it's changed here, all of it. */
  const kept = useRef<({ id: string } & WholeMessage) | null>(null);
  const queue: QueueActions = {
    rows, messages: changeable,
    takeBack: id => {
      const message = named(id);
      if (!queues || message?.state !== "waiting" || kept.current?.id === id) return false;
      void attempt(async () => {
        const whole = await queues.beginChange(chatId, message);
        if (whole === null) return void toast.info(AGENT_WROTE);
        if (editingRef.current) return queues.leaveChange(chatId, id);
        kept.current = { id, ...whole };
        edit.startQueuedEdit(id);
        if (editingRef.current !== id) queue.release!();
      });
      return true;
    },
    content: id => { const { text, files } = (kept.current?.id === id ? kept.current : named(id)) ?? { text: "" }; return boxContent(text, files); },
    release: () => {
      if (kept.current) queues?.leaveChange(chatId, kept.current.id);
      kept.current = null;
    },
    save: id => async ({ displayText, attachments, isEmpty }, same) => {
      if (!queues || isEmpty) return false;
      const text = attachments.length ? displayText.trim() : displayText, had = (kept.current?.id === id ? kept.current : named(id))?.files ?? [];
      if (!remotePromptFits(text)) return toast.error(TOO_LONG), false;
      const isThere = named(id)?.state === "waiting", files = await sentFiles(chat.folder, attachments, { there: isThere });
      // Asked once its files are there: that takes as long as they are large, and the person goes on writing.
      if (!files || !same()) return false;
      // An edited message keeps the mode and model it was written with.
      const names = files.length || (isThere && had.length);
      const saved = await attempt(() => queues.act(chatId, { do: isThere ? "change" : "save", operationId: id, text, ...(names && { files }) }), { silent: "superseded" });
      if (saved && kept.current?.id === id) kept.current = null;
      if (saved) for (const { attachmentId } of had) if (!files.some(file => file.attachmentId === attachmentId)) takeAway(chat.folder, attachmentId);
      return saved;
    },
    remove: id => {
      const message = named(id);
      if (!queues || !message || !actionsFor(message, me, waits).includes("delete")) return false;
      void attempt(() => queues.act(chatId, { do: message.state === "uncertain" ? "dismiss" : "cancel", operationId: id }));
      return true;
    },
    sendNow: id => {
      const message = named(id);
      if (!queues || !message || message.joins || !actionsFor(message, me, waits).includes("send")) return null;
      if (message.state === "uncertain") return () => attempt(() => queues.act(chatId, { do: "retry", operationId: id }));
      return () => {
        // Changed just before, it has another name.
        const now = queues.view(chatId), row = now?.messages.find(({ operationId, replaces, state }) => state === "waiting" && (operationId === id || replaces === id));
        return row && now?.turnId ? attempt(() => queues.act(chatId, { do: "steer", operationId: row.operationId, turnId: now.turnId! }), { notOwned: AGENT_WROTE }) : Promise.resolve();
      };
    },
    lost: written => void toast.info(refusalText("superseded"), written ? { description: "Your changes are still in the box." } : undefined),
  };
  const edit = useQueuedEdit({ state: rowsState, queue, editor: composer, interactive: surfaceActive, onDraft: draftBack, onLeave: NOTHING, onOtherSend: () => void submit() });
  submitRef.current = () => { if (!askDesk.submit() && !edit.enter()) void submit(); };
  recallRef.current = usePromptRecall({
    editor: composer, interactive: surfaceActive,
    prompts: () => {
      const slot = useSessionsStore.getState().sessions[chatId];
      if (!slot || editingRef.current || askDesk.owns()) return [];
      return ownPrompts(presentLeadingPrompt(slot.messages, slot.leadingPrompt), message => {
        const { sender, text } = message as RemotePrompt;
        return (!sender?.accountId || sender.accountId === me) && !isButtonRequest(text);
      });
    },
    missing: async files => {
      const target = parseRemoteWorkspaceKey(chat.folder);
      const gone = await Promise.all(files.map(async ({ attachmentId, diskPath }) =>
        target && bridge && attachmentId && diskPath && await bridge.attachments.gone(target, attachmentId) ? diskPath : ""));
      return new Set(gone.filter(Boolean));
    },
  });

  /** One that came back is a new message: the host already settled the old one. */
  const sendAgain = (id: string) => void attempt(async () => {
    const message = failed.find(item => item.operationId === id);
    if (!queues || !message) return;
    await queues.act(chatId, { do: "save", operationId: crypto.randomUUID(), text: message.text, ...(message.files && { files: message.files }), ...(view.choice && sentChoice(agent, view.choice)) });
    workspaceWork(chat.folder);
    await queues.act(chatId, { do: "dismiss", operationId: id });
  });
  const editAgain = (id: string) => {
    const message = failed.find(item => item.operationId === id);
    if (!queues || !message || !composer.serialize()?.isEmpty) return;
    composer.setContent(boxContent(message.text, message.files));
    draftRef.current();
    composer.focus();
    void attempt(() => queues.act(chatId, { do: "dismiss", operationId: id }));
  };
  const copyReturned = (id: string) => {
    const message = failed.find(item => item.operationId === id);
    if (!message) return;
    copyToClipboard(message.text);
    setCopiedId(id);
  };
  const stop = useLatestCallback(() => attempt(() => queues?.stop(chatId)));

  const activeChatId = useActiveChatId(), collapsed = usePaneComposerCollapsed(paneId) && surfaceActive;
  const handoutAsks = useHandoutAsks(chatId);
  const { concealed, cardHoldsKeyboard } = composerCardDock({
    interactive: surfaceActive, permissionCardActive: ((ask.prompt?.kind === "permission" && plan === null) || handoutAsks) && !nextLook, blockingQuestionActive: ask.prompt?.kind === "question", inFrame: boxAsk,
  });
  useComposerKeyboard({
    chatId, activeChatId, surfaceActive, interactive: surfaceActive, composerConcealed: concealed, cardHoldsKeyboard, askCollapsed: collapsed, canvasComposerSlot: null,
    composerEditor: composer.editor, focusComposer: composer.focus, composerCardRef: cardRef, composerDockRef: dockRef, askLabelRef, askPillRef,
  });
  const submitState = composerSubmitState({ streaming: turnId !== null && plan === null, hasDraft: !composer.isEmpty, editingQueuedMessage: editingId !== null, followUpPolicy: "steer" });
  const canStop = mayRun && submitState.stop;
  useStopTurnKeys({ chatId, live: surfaceActive && canStop && !collapsed, stop, composerCardRef: cardRef, composerDockRef: dockRef, canvasComposerSlotRef: NO_CANVAS });
  const fileInputRef = useRef<HTMLInputElement>(null);
  const onAttachFiles = useLatestCallback(() => fileInputRef.current?.click());
  const onFiles = useLatestCallback((files: FileList | null) => void composer.insertFiles(files).finally(() => { if (fileInputRef.current) fileInputRef.current.value = ""; }));
  useAttachFilesShortcut(cardRef, takesFiles && mayRun && surfaceActive && !collapsed && composerOwnsFocus({ chatId, activeChatId, composerConcealed: concealed, cardHoldsKeyboard }), onAttachFiles);
  const activate = useCallback(() => dispatch({ type: "SET_ACTIVE_CHAT", id: chatId }), [chatId, dispatch]);

  const guarded = !!choice && !!agent && permissionModeShowsFrame(agent.provider, currentRemoteMode(agent, choice));
  const blocked = !isNew ? undefined : !connected ? firstWaits(host, machine) : agents && !agent && bridge?.agentLists.answered(hostId) ? noAgentReady(agents.agents, host, manages) : undefined;
  const sendKey = useSendKeyNames();
  const send = composerSendButton({ ...submitState, followUpBehaviorOverride: undefined }, {
    asked: boxSend(deskView),
    preparing: starting, failed: false, held: false, empty: composer.isEmpty, canSend: !composer.isEmpty && !(isNew && connected && !agent), canSave: !composer.isEmpty,
  });
  // What the box is answered with holds still: a part is drawn again only when what it shows is another.
  const onEdit = useLatestCallback(edit.startQueuedEdit), onSaveEdit = useLatestCallback(() => void edit.saveQueuedEdit());
  const onDelete = useLatestCallback(edit.deleteQueued), onSendNow = useLatestCallback((id: string) => void edit.sendNowQueued(id)), onCopy = useLatestCallback(edit.copyQueued);
  const onResume = useLatestCallback(() => void attempt(() => queues?.resume(chatId)));
  const onEditAgain = useLatestCallback(editAgain), onSendAgain = useLatestCallback(sendAgain), onCopyReturned = useLatestCallback(copyReturned);
  const onForget = useLatestCallback((id: string) => void attempt(() => queues?.act(chatId, { do: "dismiss", operationId: id })));
  const onAgents = useLatestCallback(() => void bridge?.agentLists.refresh(hostId)), onCloseFocus = useLatestCallback(() => {
    if (composerOwnsFocus({ chatId, activeChatId, composerConcealed: concealed, cardHoldsKeyboard })) composer.focus();
  });
  const onChoose = useLatestCallback((change: RemoteChoiceChange) => isNew ? chooseForNewRemoteChat(chatId, change) : choose(change));
  const onModel = useLatestCallback((modelId: string | null) => { if (agent) onChoose(pickedModel(agent, modelId || null)); });
  const onSettings = useLatestCallback((changed: Parameters<typeof configuredModel>[1]): void => { if (choice) onChoose(configuredModel(choice, changed) satisfies ModelChange); });
  /** Only a new chat's menu has other agents. */
  const onAgent = useLatestCallback((provider: string, modelId: string | null) => {
    const next = ready.find(row => row.provider === provider);
    if (!next) return;
    dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chatId, updates: { agentId: provider } });
    // Another agent has other modes and models.
    chooseForNewRemoteChat(chatId, null);
    chooseForNewRemoteChat(chatId, pickedModel(next, modelId || null));
  });

  const { selectedId, collapsed: rowsCollapsed, setCollapsed } = rowsState, saveDisabled = editingId !== null && composer.isEmpty;
  const paused = view.paused !== null, label = pausedLabel(view, host);
  const agentWaits = connected && !paused && turnId === null && agent && view.messages.some(message => message.state === "waiting") ? waitsForAgent(agent, host) : undefined;
  const otherwise = waitingHere(view, host, connected, machine), statusMessage = otherwise ?? agentWaits, watchesProgram = surfaceActive && !!agentWaits && !!agent?.coming;
  const needsHelp = !otherwise && !!agentWaits && !!agent && agentNeedsHelp(agent), signIn = agentRefused && agent ? signInFirst(agent, host) : undefined;
  const openAgent = useMachinePage(needsHelp || signIn ? hostId : null, surfaceActive, agent?.provider);
  // Nothing tells this device how the installation there goes on.
  useEffect(() => {
    if (!watchesProgram) return;
    const timer = setInterval(onAgents, PROGRAM_POLL_MS);
    return () => clearInterval(timer);
  }, [onAgents, watchesProgram]);
  const queueCard = useMemo((): ChatBoxPlace["queue"] => ({
    messages: rows, selectedId, editingId, collapsed: rowsCollapsed, onToggleCollapsed: () => setCollapsed(value => !value), onSelect: setSelectedId,
    onEdit, onSaveEdit, saveDisabled, onDelete, onSendNow, onCopy, copiedId, steeringSupported: true, streaming: false, active: surfaceActive, agentName: "",
    paused, pausedLabel: label, onResume: paused && connected ? onResume : undefined, senderOf, actionsOf, statusMessage, onSettings: needsHelp ? openAgent : undefined,
  }), [actionsOf, connected, copiedId, editingId, label, onCopy, onDelete, onEdit, onResume, onSaveEdit, onSendNow, needsHelp, openAgent, paused, rows, rowsCollapsed, saveDisabled, selectedId, senderOf, setCollapsed,
    setSelectedId, statusMessage, surfaceActive]);
  // A file that is gone here belongs to one that still waits.
  const problem = signIn ?? (view.problem === undefined || view.problem === "file-gone" ? undefined : refusalText(view.problem, host));
  const beside = useMemo(() => (
    <QueuedMessagesCard
      messages={returned} notSent selectedId={null} editingId={null} collapsed={returnedCollapsed} onToggleCollapsed={() => setReturnedCollapsed(value => !value)} statusMessage={problem}
      onEdit={onEditAgain} onSaveEdit={NOTHING} saveDisabled onDelete={onForget} onSendNow={onSendAgain} onCopy={onCopyReturned} copiedId={copiedId} actionsOf={mayRun ? undefined : ONLY_DELETE}
      steeringSupported streaming={false} active={surfaceActive} agentName="" onSettings={signIn ? openAgent : undefined}
    />
  ), [copiedId, mayRun, onCopyReturned, onEditAgain, onForget, onSendAgain, openAgent, problem, returned, returnedCollapsed, signIn, surfaceActive]);
  const agentName = askPillAgentName(provider || null, null), onSay = useLatestCallback((text: string) => void say(text));
  const onNote = useLatestCallback(() => void submit("allow")), noted = plan !== null && editingId === null && !composer.isEmpty;
  const asks = useMemo(() => <RemoteApprovals plan={plan} agentName={provider ? agentName : undefined} onSay={onSay} onNote={noted ? onNote : undefined} stop={canStop ? stop : undefined} chatId={chatId} surfaceActive={surfaceActive} ask={ask} />, [agentName, ask, canStop, chatId, noted, onNote, onSay, plan, provider, stop, surfaceActive]);
  const held = !connected || starting;
  const offered = useMemo(() => agent && offeredAgents(isNew ? ready : [agent]), [agent, isNew, ready]);
  const catalog = useMemo(() => offeredCatalog(offered?.find(row => row.id === agent?.provider)?.models ?? []), [agent, offered]);
  const pills = useMemo(() => {
    if (!agent || !offered || !choice) return null;
    const { model, effort, fast, speed } = shownModel(agent, choice);
    return <>
      <ModelPill offered={offered} agentId={agent.provider} initialize={catalog} value={model} effort={effort} fast={fast} speed={speed} active={surfaceActive} disabled={held}
        onRefreshModels={onAgents} onCloseFocus={onCloseFocus} onChange={onModel} onSelectAgentModel={picked => onAgent(picked.agentId, picked.model)} onConfigure={(_, changed) => onSettings(changed)} />
      {!!agent.permissionModes?.length && <PermissionToggle agentId={agent.provider} model={choice.modelId} availableModes={shownModes(agent, choice.modelId)} currentModeId={currentRemoteMode(agent, choice)}
        disabled={held} onSelectMode={modeId => onChoose({ modeId })} cycleRef={cycle} />}
    </>;
  }, [agent, catalog, choice, held, offered, onAgent, onAgents, onChoose, onCloseFocus, onModel, onSettings, surfaceActive]);
  const place = useMemo((): ChatBoxPlace => ({
    queue: queueCard, beside, asks, pills, attach: takesFiles ? { onAttachFiles, onFiles, fileInputRef } : undefined, context: there.context, onStop: stop, stopBlocked: connected ? undefined : NOT_CONNECTED,
    instead: mayRun ? undefined : (
      <ComposerReplacementBar icon={<BotOff className="text-fg2 size-4 shrink-0" aria-hidden />} message={`You can’t run agents on ${host}.`} cardProps={{ "data-remote-no-agents": "" }} />
    ),
  }), [asks, beside, connected, host, mayRun, onAttachFiles, onFiles, pills, queueCard, stop, takesFiles, there.context]);
  return (
    <AskDeskContext.Provider value={askDesk}><TooltipProvider>
      <div data-remote-chat-dock="" className="w-full min-w-0 shrink-0">
        <ChatBox
          composerDockRef={dockRef} composerCardRef={cardRef} surfaceActive={surfaceActive} interactive={surfaceActive} composerConcealed={concealed}
          ask={{ collapsed, agent: agentName, onActivate: activate, buttonRef: askPillRef, labelRef: askLabelRef }}
          canvasComposerSlot={null} onBringBack={NOTHING} composerGuarded={guarded}
          composerEditorContent={composer.editorContent} composerSuggestionPopup={composer.suggestionPopup} dragActive={composer.dragActive} dragHandlers={composer.dragHandlers}
          composerSubmit={boxAsk ? { primary: "send", stop: submitState.stop } : submitState} submitComposer={() => { if (!askDesk.submit()) void submit(); }} asked={boxAsk?.asked} isWriting={() => askDesk.isWriting() || !!editingRef.current} saveQueuedEdit={edit.saveQueuedEdit}
          edit={editingId && !boxAsk ? { onCancel: () => edit.exitQueuedEdit(), canSave: !composer.isEmpty } : undefined}
          send={{ ...send, blocked }} sendKey={sendKey} place={place}
        />
      </div>
    </TooltipProvider></AskDeskContext.Provider>
  );
}
