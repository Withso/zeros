// One Bot in the main area: its identity at the top, the private
// conversation, and the dock above the composer. Reading never wakes the
// Bot; only an accepted Send can. Lifecycle writes carry the Bot's revision
// and refetch everything they affect.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleDashed, PlugZap, ServerCrash, Settings, TriangleAlert } from "lucide-react";

import {
  getBotFile,
  removeBotQueueItem,
  retryBotMessage,
  retryBotWake,
  sendBotQueueItem,
  updateBotQueue,
  type BotAction,
  type BotMessage,
  type BotProfile,
  type BotQueueItem,
  type BotResult,
  type BotSummary,
} from "../../platform/cloud-bots";
import { cn } from "../../shared/ui/cn";
import { Button } from "../../shared/ui/primitives/button";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "../../shared/ui/primitives/dialog";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { Popover, PopoverContent, PopoverTrigger } from "../../shared/ui/primitives/popover";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { toast } from "../../shared/ui/primitives/elements";
import { LocalLinkHtml } from "../agent/local-links/text";
import { renderMarkdown } from "../agent/markdown";
import { requestProviderSettings, requestUserSettingsSection } from "../settings/settings-navigation";
import { ControlPlaneError } from "../team/control-plane";
import { openUpgradeToPro } from "../team/organization-plan";
import { BotAvatar } from "./avatar";
import { OfflineLine, PausedLine, PendingCard, ProEndedBar, RestoreBar, blockerLead, type PendingAction, type PendingRow } from "./bot-dock";
import { BotComposer } from "./bot-composer";
import { BotRetryLine } from "./bot-retry-line";
import { allowFile, refuseFile, refusedFiles, useRefusedFiles } from "./bot-files";
import { discardPendingSend, pendingSend, sendToBot, settlePendingSend, takePendingSend, usePendingSend, type PendingSend } from "./bot-send";
import { STOP_WAIT_MS, checkStop, endStop, noteStop, runningRequest, stopBot, stopOutcome, tellOverdue, useBotStop, type BotStopDeps, type BotStopResult } from "./bot-stop";
import { BotThread } from "./bot-thread";
import { openBotResult, useCurrentGate } from "./bot-open";
import { LifecycleConfirm, lifecycleErrorText, runBotAction, settleBotAction } from "./bot-general";
import { mergeDrafts, QueueEdit, type QueueEditDeps } from "./bot-queue-edit";
import {
  blockerTitle,
  changeableOptions,
  choiceOf,
  dockKind,
  fieldChoice,
  heldChoice,
  isModelGone,
  isOffered,
  isReallyGone,
  lostItsModel,
  modelName,
  modelOf,
  recoveryOf,
  retryableTurn,
  botIsBusy,
  errorText,
  isRefused,
  liveActivity,
  offlineLabel,
  pausedLabel,
  proEnded,
  profileModelSummary,
  queueAction,
  queueCountLabel,
  sameChoice,
  sameModel,
  takesChoice,
  wakeFailed,
  type ModelChoice,
  type SendBlocker,
} from "./bots-model";
import { botHistoryCache, unverifiedHistory, botKey, botProfileCache, publishTaken, readWholeHistory, refreshBot, refreshBotOptions, rereadBot, rereadBotOptions, useBotHistory, useBotModels, useBotProfile, useBotProjects, useOnline, useWatchBot, type BotsScope } from "./bots-data";
import { botDraft, botPick, setBotDraft, setBotPick, useBotPick } from "./bots-nav";

const NO_MESSAGES: BotMessage[] = [];
/** Before a Stop is called unconfirmed, the conversation is read once more: a missed change is no reason. */
const STOP_READ_MS = 2_000;

export interface BotViewProps {
  scope: BotsScope;
  summary: BotSummary;
  /** When the list that `summary` is from was read. */
  summaryAt?: number;
  active: boolean;
  /** The account's word on Pro, until the conversation is read. */
  needsPro?: boolean;
  onOpenGeneral: () => void;
  onReconnect: () => void;
}

export function BotView({ scope, summary, summaryAt = 0, active, needsPro = false, onOpenGeneral, onReconnect }: BotViewProps) {
  const id = summary.id;
  const key = botKey(scope, id);
  const profile = useBotProfile(scope, id);
  const history = useBotHistory(scope, id);
  useWatchBot(scope, id, active);
  const pending = usePendingSend(key);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraftState] = useState(() => botDraft(key));
  const [editing, setEditing] = useState<{ id: string; stash: string } | null>(null);
  const [selectedRow, setSelectedRow] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [opening, setOpening] = useState<ReadonlySet<string>>(() => new Set());
  const [file, setFile] = useState<{ name: string; markdown: string } | null>(null);
  const denied = useRefusedFiles(key);
  const online = useOnline();

  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    setBotDraft(key, text);
  }, [key]);

  // A repository this Bot has read from is closed to its owner, and with it the conversation.
  const closed = history.data === null;
  const lifecycle = history.data?.lifecycle ?? summary.lifecycle;
  const activity = history.data?.activity ?? summary.activity;
  // Only the Bot on screen is followed: of one that went to sleep meanwhile, the list can know it before its conversation is read again.
  const machineActivity = summaryAt > history.updatedAt ? summary.activity : activity;
  // Lifecycle writes carry the confirmed profile revision, never a guess at a newer one.
  const revision = profile.data?.revision ?? summary.revision;
  const queue = history.data?.queue ?? [];
  const messages = history.data?.messages ?? NO_MESSAGES;
  const withoutPro = proEnded(history.data, needsPro);
  const archived = lifecycle === "archived";
  const stop = useBotStop(key);
  const stopOverdue = !!stop?.overdue && !archived;
  const recovery = recoveryOf(history.data);
  // A failed first setup and a lost machine both need replacement. Only the
  // former has a request that the service can safely retry on a new machine.
  const last = messages[messages.length - 1];
  const setupFailed = recovery === "replace" && history.data?.failureReason === "start_failed" && last?.failureReason === "start_failed";
  const unanswered = !stopOverdue && !withoutPro && lifecycle === "active" && last?.role === "user" &&
    (setupFailed || recovery !== "replace" && wakeFailed(history.data) && wakeFailed(last)) ? last : null;
  const didntWake = !!unanswered;

  // ── The model of the next message ──
  // Each message carries the one the field shows. An older service takes none: every message goes to the Bot's own.
  const own = useMemo(() => (profile.data ? choiceOf(profile.data) : null), [profile.data]);
  const models = useBotModels(closed || archived || withoutPro ? null : scope, own?.agent);
  const { options } = models;
  const picked = useBotPick(key);
  const namesModel = takesChoice(options, history.data) || (!options && !!picked);
  const changeable = useMemo(() => changeableOptions(options, own?.agent), [options, own?.agent]);
  const chosen = own && namesModel ? fieldChoice({ picked, queue, own, options: changeable }) : null;
  const noModel = !own || !namesModel || chosen ? undefined
    : models.disconnected ? blockerTitle({ kind: "reconnect", agent: own.agent })
      : models.outdated ? "Loading models" : "No models are available to this organization";
  const pickModel = useCallback((choice: ModelChoice) => setBotPick(key, choice), [key]);
  /** A message that never started keeps its model, unless the person picked another one since or its own is gone. */
  const retryModel = (message: BotMessage): ModelChoice | undefined => {
    const before = message.choice ?? own;
    return chosen && (picked || (changeable && before && !isOffered(changeable, before))) ? chosen : undefined;
  };
  /** The service took a message with this model: a pick that was for it is used up. */
  const pickSent = useCallback((choice: ModelChoice | undefined) => {
    if (sameChoice(botPick(key), choice)) setBotPick(key, null);
  }, [key]);

  // A paused Bot, a lost machine, one that didn't wake and an unconfirmed Stop refuse new sends:
  // the draft stays editable until Resume, Recover, Retry or Check again. A closed conversation and one without Pro take none.
  const refusesSendRef = useRef(false);
  refusesSendRef.current = closed || withoutPro || lifecycle === "paused" || recovery !== null || didntWake || stopOverdue;

  // An accepted send stays as a bubble until history carries it.
  useEffect(() => {
    if (!history.data) return;
    const ids = new Set(history.data.messages.map((message) => message.id));
    const newestUser = [...history.data.messages].reverse().find((message) => message.role === "user");
    settlePendingSend(key, ids, newestUser?.text ?? null);
  }, [history.data, key]);

  const refresh = useCallback(() => refreshBot(scope, id), [id, scope]);
  const gate = useCurrentGate(active, scope.userId, scope.organizationId, id);
  // Leaving the page closes what this Bot opened over it, and so does losing access.
  const showsRef = useRef(false);
  showsRef.current = active && !closed;
  useEffect(() => { if (!active || closed) { setFile(null); setArchiving(false); } }, [active, closed]);

  // Access is asked again with the conversation: a file refused before may open now.
  const { updatedAt: readAt } = history;
  useEffect(() => {
    if (!active || closed) return;
    for (const fileId of refusedFiles(key)) getBotFile(scope.organizationId, id, fileId).then(() => allowFile(key, fileId), () => {});
  }, [active, closed, id, key, readAt, scope.organizationId]);

  const [askingAccess, setAskingAccess] = useState(false);
  const askAccess = async () => {
    setAskingAccess(true);
    await rereadBot(scope, id);
    setAskingAccess(false);
  };

  const [restoreFailed, setRestoreFailed] = useState(false);
  useEffect(() => { if (!archived) setRestoreFailed(false); }, [archived]);
  const runAction = useCallback(async (action: BotAction) => {
    setBusy(action);
    try {
      if (action === "restore") {
        const outcome = await settleBotAction(scope, id, action, revision);
        setRestoreFailed(outcome === "failed");
        if (outcome === "changed") toast.error(`${profile.data?.name ?? summary.name} changed. Check it and try again.`);
      } else await runBotAction(scope, id, action, revision);
    } catch (error) {
      toast.error(lifecycleErrorText(error, profile.data?.name ?? summary.name, "Couldn’t update the Bot"));
    } finally {
      // Every lifecycle change advances the revision: read the Bot again either way.
      refresh();
      setBusy(null);
    }
  }, [id, profile.data?.name, refresh, revision, scope, summary.name]);

  // ── Stop ──
  const stopDeps = useMemo<BotStopDeps>(() => ({
    stop: (at) => runBotAction(scope, id, "stop", at),
    read: async () => {
      const fresh = await rereadBot(scope, id);
      if (!fresh) refresh();
      return fresh;
    },
  }), [id, refresh, scope]);
  const [checkingStop, setCheckingStop] = useState(false);
  const tellStop = (result: BotStopResult) => {
    const botName = profile.data?.name ?? summary.name;
    if (result.kind === "changed") toast.error(`${botName} changed. Check it and try again.`);
    else if (result.kind === "failed") toast.error(errorText(result.error, "Couldn’t stop"));
  };
  const requestStop = async () => {
    // The request on screen: a message just accepted may not be in the conversation yet.
    const messageId = (pending?.state === "accepted" ? pending.receiptId : null) ?? runningRequest(messages);
    tellStop(await stopBot(key, { messageId, revision }, stopDeps));
  };
  const checkStopAgain = async () => {
    setCheckingStop(true);
    tellStop(await checkStop(key, stopDeps));
    setCheckingStop(false);
  };

  // The conversation confirms a Stop, or shows one that another window or device made.
  // Of a closed one, only the Bot itself still says whether anything runs.
  useEffect(() => {
    if (closed && stop && !stop.sending && !botIsBusy(activity)) endStop(key, stop.id);
    if (!history.data) return;
    if (stop) {
      if (stopOutcome(history.data, stop.messageId) === "stopped") endStop(key, stop.id);
    } else if (!archived) {
      const waiting = history.data.messages.find((message) => message.stopPending);
      if (waiting) noteStop(key, waiting.id);
    }
  }, [activity, archived, closed, history.data, key, stop]);

  const waitingStop = stop && !stop.overdue ? stop.id : null;
  const stoppedAt = stop?.at ?? 0;
  useEffect(() => {
    if (!active || waitingStop === null) return;
    // Back after longer than the wait: read first, and give the answer its moment.
    const left = Math.max(STOP_READ_MS, stoppedAt + STOP_WAIT_MS - Date.now());
    const read = setTimeout(() => void stopDeps.read(), left - STOP_READ_MS);
    const tell = setTimeout(() => tellOverdue(key, waitingStop), left);
    return () => { clearTimeout(read); clearTimeout(tell); };
  }, [active, key, stopDeps, stoppedAt, waitingStop]);

  /** The service sends the named request again, once; this window never sends it. */
  const retryingRef = useRef(false);
  const retryWake = useCallback(async (messageId: string, choice?: ModelChoice) => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setBusy("recover");
    const failed = await retryBotWake(scope.organizationId, id, revision, messageId, ...(choice ? [choice] as const : [])).then(() => null, (error: unknown) => ({ error }));
    if (failed && isModelGone(failed.error)) refreshBotOptions(scope);
    // Read what happened before anything is offered again: an answer may be lost, or another window was first.
    const fresh = await rereadBot(scope, id);
    if (!fresh) refresh();
    if (!failed || sameChoice(botProfileCache.peekSnapshot(key).data, choice)) pickSent(choice);
    if (failed && (!fresh || wakeFailed(fresh) || fresh.failureReason === "start_failed")) {
      const botName = profile.data?.name ?? summary.name;
      // A service that doesn't know this Retry answers 400, in words for developers.
      const error = failed.error instanceof ControlPlaneError && failed.error.status === 400 ? null : failed.error;
      toast.error(lifecycleErrorText(error, botName, setupFailed ? `Couldn’t set up ${botName}` : `Couldn’t wake ${botName}`));
    }
    retryingRef.current = false;
    setBusy(null);
  }, [id, key, pickSent, profile.data?.name, refresh, revision, scope, setupFailed, summary.name]);

  /** The try that the service took again: its card offers nothing, also while the new one can't be read yet. */
  const [taken, setTaken] = useState<string | null>(null);
  /** Asks the service for the try it names again. An error stands in the card while that still offers Retry, and never becomes a send. */
  const retryTurn = async (messageId: string) => {
    const failed = await retryBotMessage(scope.organizationId, id, messageId).then(() => null, (error: unknown) => ({ error }));
    if (!failed) setTaken(messageId);
    else if (isModelGone(failed.error)) refreshBotOptions(scope);
    // An answer may be lost, or another window was first: read what happened before anything is offered again.
    if (!await rereadBot(scope, id)) refresh();
    if (!failed) return;
    const changed = failed.error instanceof ControlPlaneError && failed.error.status === 409;
    throw new Error(errorText(changed ? null : failed.error, "Couldn’t retry. Try again."));
  };

  const send = async (text: string, retry?: "same-key" | "new-key", { keepDraft = false } = {}) => {
    // Without a model only the request that already went out can be asked for again.
    if (refusesSendRef.current || (noModel && retry !== "same-key") || (!retry && isUnsent(pendingSend(key)))) return;
    if (!retry && !keepDraft) setDraft("");
    // A pick that is gone was already replaced on screen: that one is what is sent now, and what it's for.
    if (retry !== "same-key" && chosen && picked && !sameChoice(picked, chosen)) setBotPick(key, chosen);
    const outcome = await sendToBot(scope.organizationId, id, key, text, { retry, choice: chosen ?? undefined });
    if (outcome.kind === "blocked") {
      if (outcome.blocker.kind === "failed") refreshBotOptions(scope);
    } else {
      publishTaken(scope, id, outcome.choice, outcome.kind === "queued" ? outcome.item : undefined);
      pickSent(outcome.choice);
    }
    // Dispatch advances the Bot's revision even when the send is refused.
    refresh();
  };

  const itemOf = (itemId: string): BotQueueItem | undefined => queue.find((item) => item.id === itemId);

  const queueWrite = useCallback(async (label: string, write: () => Promise<void>) => {
    try {
      await write();
    } catch (error) {
      toast.error(errorText(error, label));
    } finally {
      refresh();
    }
  }, [refresh]);

  /** The first waiting message goes out with its own model. A held one has to name it, and takes the field's when its own is gone. */
  const sendWaiting = async (item: BotQueueItem) => {
    const choice = lostItsModel(item) ? heldChoice(changeable, item.choice, chosen) : null;
    const replaced = !!choice && !(item.choice && sameModel(choice, item.choice));
    setBusy("send-queue");
    try {
      await sendBotQueueItem(scope.organizationId, id, item.id, item.revision, ...(choice ? [choice] as const : []));
      if (choice) {
        publishTaken(scope, id, choice);
        if (replaced) pickSent(choice);
      }
    } catch (error) {
      const reread = isModelGone(error) ? rereadBotOptions(scope) : null;
      // The page itself says that the model or its agent is gone, unless it already did.
      const [fresh, reoffered] = reread && !replaced ? await Promise.all([rereadBot(scope, id), reread]) : [null, null];
      const held = fresh?.queue.find((entry) => entry.id === item.id), wanted = held?.choice ?? own;
      if (!lostItsModel(held) || !reoffered || !wanted || modelOf(reoffered, wanted.agent, wanted.model)) toast.error(errorText(error, "Couldn’t send"));
    } finally {
      refresh();
      setBusy(null);
    }
  };

  // ── Editing a queued message ──
  const editRef = useRef<QueueEdit | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const stashRef = useRef("");
  const [savingEdit, setSavingEdit] = useState(false);

  const queueDeps = useMemo<QueueEditDeps>(() => ({
    update: (itemId, patch) => updateBotQueue(scope.organizationId, id, itemId, patch),
    reload: async () => {
      const fresh = await readWholeHistory(scope.organizationId, id);
      botHistoryCache.setData(key, fresh);
      return fresh.queue;
    },
  }), [id, key, scope.organizationId]);

  const startEdit = (itemId: string) => {
    const item = itemOf(itemId);
    if (!item || editRef.current) return;
    editRef.current = new QueueEdit(queueDeps, item);
    stashRef.current = draft;
    setEditing({ id: itemId, stash: draft });
    setDraftState(item.text);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const endEdit = async (save: boolean) => {
    const editor = editRef.current;
    if (!editor || savingEdit) return;
    setSavingEdit(true);
    const result = await editor.finish(save ? draftRef.current : null);
    setSavingEdit(false);
    refresh();
    if (editRef.current !== editor) return;
    if (result.kind === "failed") {
      toast.error(errorText(result.error, save ? "Couldn’t save that message. Try again." : "Couldn’t release that message. Try again."));
      return;
    }
    editRef.current = null;
    setEditing(null);
    setDraft(mergeDrafts(stashRef.current, result.kind === "gone" ? result.text : null));
    if (result.kind === "gone" && result.text) toast("That message was already sent. Your edit is in the composer.");
  };

  // Leaving the Bot mid-edit saves the typed text and releases the hold; the
  // earlier draft stays, and an edit that cannot land joins it.
  useEffect(() => () => {
    const editor = editRef.current;
    if (!editor) return;
    editRef.current = null;
    setBotDraft(key, stashRef.current);
    void editor.finish(draftRef.current).then((result) => {
      if (result.kind !== "done" && result.text) setBotDraft(key, mergeDrafts(botDraft(key), result.text));
      refreshBot(scope, id);
    });
  }, [id, key, scope]);

  const removeItem = (itemId: string) => {
    if (editRef.current?.itemId === itemId) {
      editRef.current = null;
      setDraft(stashRef.current);
      setEditing(null);
    }
    void queueWrite("Couldn’t delete that message", async () => {
      // The hold advanced the item's revision: delete against the confirmed one.
      const item = (await queueDeps.reload()).find((entry) => entry.id === itemId);
      if (item) await removeBotQueueItem(scope.organizationId, id, itemId, item.revision);
    });
  };

  const openFile = useCallback(async (message: BotMessage) => {
    if (!message.file) return;
    const fileId = message.file.id;
    setOpening((set) => new Set(set).add(fileId));
    const isCurrent = gate();
    try {
      const loaded = await getBotFile(scope.organizationId, id, fileId);
      // A late answer never opens a dialog after the owner left this Bot or page.
      if (isCurrent() && showsRef.current) setFile(loaded);
    } catch (error) {
      // Refused for lack of access: the card says so and names nothing. A file that is gone keeps its short notice.
      if (error instanceof ControlPlaneError && error.code === "bot_source_unverified") botHistoryCache.setData(key, unverifiedHistory);
      else if (error instanceof ControlPlaneError && error.code === "bot_source_denied") botHistoryCache.setData(key, null);
      else if (isRefused(error)) refuseFile(key, fileId);
      else if (isCurrent()) toast.error(errorText(error, "Couldn’t open that file"));
    } finally {
      setOpening((set) => { const next = new Set(set); next.delete(fileId); return next; });
    }
  }, [gate, id, key, scope.organizationId]);

  const openResult = useCallback(async (result: BotResult) => {
    setOpening((set) => new Set(set).add(result.id));
    const isCurrent = gate();
    try {
      await openBotResult(scope.organizationId, id, result, isCurrent);
    } catch (error) {
      if (isCurrent()) toast.error(errorText(error, result.kind === "git" ? "Couldn’t open that change" : "Couldn’t open that session"));
    } finally {
      setOpening((set) => { const next = new Set(set); next.delete(result.id); return next; });
    }
  }, [gate, id, scope.organizationId]);

  const running = liveActivity({ lifecycle, activity, activityLabel: (history.data as { activityLabel?: string | null } | undefined)?.activityLabel ?? null });
  // An unconfirmed Stop has its card: nothing here still claims to work or offers Stop.
  const live = !running || stopOverdue ? null : stop ? { ...running, label: "Stopping" } : running;
  const name = profile.data?.name ?? summary.name;
  const avatar = profile.data?.avatar ?? summary.avatar;
  const summaryOf = (choice: ModelChoice | null) => (choice ? profileModelSummary(choice.agent, choice.model, choice.effort, choice.fast) : "");
  const modelText = summaryOf(own);
  // A message that is edited keeps its model.
  const editedItem = editing ? itemOf(editing.id) : undefined;
  const shownModel = editedItem ? editedItem.choice ?? own : chosen ?? own;
  const modelMenu = changeable?.agents.length && shownModel && !editing && !closed ? { options: changeable, choice: shownModel, onChange: pickModel } : null;

  // ── Dock: one surface above the composer (bots-model dockKind) ──
  const blocked = pending?.state === "blocked" && pending.blocker ? pending : null;
  const kind = closed ? (archived && !withoutPro ? "restore" : stopOverdue ? "stop" : null)
    : withoutPro && !stopOverdue ? (queue.length || blocked ? "queue" : null)
      : setupFailed && unanswered ? "wake" : dockKind({ lifecycle, blocked: !!blocked, recovery, wakeFailed: didntWake, stopUnconfirmed: stopOverdue, queueLength: queue.length });
  const action = queueAction(queue, lifecycle, activity);
  const editingReason = editing ? "Finish editing first" : undefined;
  // Only the read profile confirms scope: undefined until then. A legacy project-scoped Bot names its
  // project; a confirmed project-free Bot never reads the project list.
  const projectScope = profile.data ? profile.data.projectId : undefined;
  const recoveryProjects = useBotProjects(scope, recovery === "replace" && typeof projectScope === "string");
  const projectName = typeof projectScope === "string"
    ? recoveryProjects.data?.projects.find((entry) => entry.id === projectScope)?.name ?? null
    : null;
  // Until the scope is known, keep the checkout warning and hold replacement.
  const scopeReason = recovery === "replace" && projectScope === undefined
    ? (profile.readError ? `Couldn’t load ${name}’s details` : `Loading ${name}’s details`)
    : undefined;
  const markOf = (choice: ModelChoice | null | undefined) =>
    (choice && own && !sameModel(choice, own) ? { agent: choice.agent, name: modelName(options, choice) } : undefined);
  const isGone = (choice: ModelChoice) => isReallyGone(changeable, choice, own?.agent);
  /** A held message whose model is gone, or that Send gives another one, doesn't name its own. */
  const keepsModel = (item: BotQueueItem) => {
    if (!lostItsModel(item)) return true;
    const given = heldChoice(changeable, item.choice, chosen);
    return !!item.choice && !isGone(item.choice) && (!given || sameModel(given, item.choice));
  };
  const queueRows: PendingRow[] = queue.map((item) => ({
    id: item.id, text: item.text, editable: !withoutPro, model: keepsModel(item) ? markOf(item.choice) : undefined,
  }));
  const rowHandlers = {
    // A change begun before Pro ended waits with its text, and goes on with Pro.
    editingId: withoutPro ? null : editing?.id ?? null,
    selectedId: withoutPro ? null : selectedRow,
    onSelect: setSelectedRow,
    onEdit: startEdit,
    onSaveEdit: () => void endEdit(true),
    onCancelEdit: () => void endEdit(false),
    onDelete: removeItem,
  };
  // A message a blocker kept heads the queue in every card. While another row
  // is edited it stays put: taking it back would mix it into that row's text.
  const keptRows: PendingRow[] = blocked
    ? [{
        id: "held", text: blocked.text, editable: !withoutPro && !editing && blocked.blocker?.kind !== "unconfirmed",
        // Only a message that is asked for again keeps the model it was sent with.
        model: repeatsItself(blocked.blocker) ? markOf(blocked.choice) : undefined,
      }, ...queueRows]
    : queueRows;
  const keptRowHandlers = {
    ...rowHandlers,
    onEdit: (rowId: string) => {
      if (rowId !== "held") return startEdit(rowId);
      const text = takePendingSend(key);
      if (text !== null) { setDraft(mergeDrafts(draft, text)); inputRef.current?.focus(); }
    },
    onDelete: (rowId: string) => (rowId === "held" ? discardPendingSend(key) : removeItem(rowId)),
  };
  /** Settings opens at the agent that is meant. */
  const connectAgent = (agent: string | null) => {
    requestProviderSettings(agent ?? own?.agent ?? "claude");
    onReconnect();
  };
  const failureTitle = setupFailed ? `Couldn’t set up ${projectName ?? name}` : `${name} didn’t wake`;
  // The original message appears once in the card until the service retries it.
  const shownMessages = useMemo(() => (unanswered ? messages.slice(0, -1) : messages), [messages, unanswered]);
  // The card of a message refused for the same reason says it already.
  const saysDisconnected = kind === "blocker" && models.disconnected && blocked?.blocker?.kind === "reconnect";
  let dock: ReactNode = null;
  if (kind === "restore") {
    dock = <RestoreBar name={name} busy={busy === "restore"} failed={restoreFailed} onRestore={() => void runAction("restore")} />;
  } else if (kind === "stop") {
    dock = (
      <PendingCard
        kind="stop"
        title="Stop not confirmed"
        lead={<CircleDashed className="text-yellow-text size-3.5" strokeWidth={1.5} aria-hidden="true" />}
        rows={closed ? [] : keptRows}
        action={{ label: "Check again", icon: "check", busy: checkingStop, onClick: () => void checkStopAgain() }}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "blocker" && blocked?.blocker) {
    dock = (
      <PendingCard
        kind="blocker"
        title={blockerTitle(blocked.blocker)}
        lead={blockerLead(blocked.blocker)}
        rows={keptRows}
        action={blockerAction(blocked.blocker, {
          retry: () => void send(blocked.text, "new-key"),
          check: () => void send(blocked.text, "same-key"),
          reconnect: () => connectAgent(blocked.blocker?.kind === "reconnect" ? blocked.blocker.agent : null),
          review: onOpenGeneral,
          noModel,
        })}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "wake" && unanswered) {
    dock = (
      <PendingCard
        kind="wake"
        title={failureTitle}
        lead={<TriangleAlert className="text-red-text size-3.5" strokeWidth={1.5} aria-hidden="true" />}
        rows={[{ id: unanswered.id, text: unanswered.text, editable: false }, ...keptRows]}
        secondary={setupFailed ? {
          label: "Open setup", icon: "review",
          onClick: () => { requestUserSettingsSection("cloud-computer"); onReconnect(); },
        } : null}
        // A machine that can't be started again leaves nothing to offer here.
        action={recovery ? {
          label: "Retry",
          icon: "retry",
          busy: busy === "recover",
          disabledReason: editingReason ?? noModel,
          onClick: () => void retryWake(unanswered.id, retryModel(unanswered)),
        } : null}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "recovery" && recovery) {
    // The queue stays listed and editable; Recover never sends it.
    dock = (
      <PendingCard
        kind="recovery"
        title={recovery === "replace" ? `${name}’s machine can’t be restored` : `${name}’s machine stopped`}
        lead={<ServerCrash className="text-yellow-text size-3.5" strokeWidth={1.5} aria-hidden="true" />}
        detail={recovery === "replace"
          ? projectScope !== null
            ? `Messages and delivered files stay readable. The old checkout and its uncommitted files can’t be recovered. Recovery starts a new Cloud machine${projectName ? ` for ${projectName}` : ""}.`
            : "Messages and delivered files stay readable. Recovery starts a new Cloud machine."
          : undefined}
        rows={keptRows}
        action={{
          label: recovery === "replace" ? "Recover on a new machine" : "Recover",
          icon: "retry",
          primary: recovery === "replace",
          busy: busy === "recover",
          disabledReason: editingReason ?? scopeReason,
          onClick: () => void runAction("recover"),
        }}
        // A new machine loses the old checkout: archiving keeps everything else as it is.
        secondary={recovery === "replace"
          ? { label: "Archive", icon: "archive", disabledReason: editingReason, onClick: () => setArchiving(true) }
          : null}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "queue") {
    const first = queue[0]!;
    const lost = !withoutPro && lifecycle === "active" && lostItsModel(first);
    const wanted = lost ? first.choice ?? own : null;
    const goneModel = wanted && isGone(wanted) ? wanted : null;
    const given = lost ? heldChoice(changeable, first.choice, chosen) : null;
    const pendingAction: PendingAction | null = withoutPro ? null : action === "resume" || lifecycle === "paused"
      ? { label: "Resume", icon: "resume", busy: busy === "resume", onClick: () => void runAction("resume") }
      : action === "send"
        ? {
            label: "Send",
            icon: "send",
            busy: busy === "send-queue",
            // Which model it takes has to be on screen first.
            disabledReason: editingReason ?? (lost ? (given && options ? undefined : noModel ?? (models.readError ? "Couldn’t load models" : "Loading models")) : undefined),
            onClick: () => void sendWaiting(first),
          }
        : null;
    dock = (
      <PendingCard
        kind="queue"
        title={goneModel ? `${modelName(options, goneModel)} isn’t available any more` : queueCountLabel(keptRows.length)}
        lead={goneModel ? <TriangleAlert className="text-red-text size-3.5" strokeWidth={1.5} aria-hidden="true" /> : undefined}
        rows={keptRows}
        action={pendingAction}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "paused") {
    dock = <PausedLine label={pausedLabel(activity)} busy={busy === "resume"} onResume={() => void runAction("resume")} />;
  }

  // ── The card of a turn that ended in an error ──
  // Only the owner's last message can be asked for again. The service names its latest try, which may have another ID
  // than the message, also while others wait. An older one names none: then it goes out as a new send, when nothing waits.
  const named = history.data?.retryMessageId;
  const asked = [...messages].reverse().find((message) => message.role === "user");
  const readOnly = withoutPro || archived || pending?.state === "sending" || pending?.state === "accepted" || (!!named && named === taken);
  const sendAgain = named !== undefined || readOnly || noModel ? null
    : retryableTurn(messages, { lifecycle, activity, queueLength: queue.length, recovery, pending: !!pending || didntWake });
  const retry = readOnly || !asked ? null
    : named ? { messageId: asked.id, onRetry: () => retryTurn(named) }
      : sendAgain && { messageId: sendAgain.messageId, onRetry: () => send(sendAgain.text, undefined, { keepDraft: true }) };
  const signIn = readOnly || !asked ? null : { messageId: asked.id, onSignIn: connectAgent };

  const recoverHint = recovery && !didntWake ? "Recover to send" : undefined;
  const wakeReason = didntWake ? `${failureTitle}.${recovery ? " Retry to send." : ""}` : undefined;
  const firstLoad = history.data === undefined;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-bot-view={id} data-bot-lifecycle={lifecycle}>
      <div className="absolute top-2.5 right-2.5 z-1">
        <Tooltip label="Settings" side="bottom">
          <IconButton type="button" size="standard" label="Settings" onClick={onOpenGeneral} className="border-border2" data-bot-gear="">
            <Settings strokeWidth={1.5} />
          </IconButton>
        </Tooltip>
      </div>
      <BotIdentity scope={scope} profile={profile.data} profileError={profile.readError} onRetryProfile={profile.refresh} name={name} avatar={avatar} activity={machineActivity} lifecycle={lifecycle} modelText={modelText} />
      {closed ? (
        <div className="mx-auto flex w-full max-w-3xl flex-1 items-center px-6" data-bot-closed="">
          <BotRetryLine cause={history.unverified ? "Couldn’t verify repository access" : `You don’t have access to a repository ${name} has read from.`} busy={askingAccess} onRetry={() => void askAccess()} className="justify-center" />
        </div>
      ) : firstLoad ? (
        history.readError ? (
          <div className="mx-auto flex w-full max-w-3xl flex-1 items-center px-6">
            <BotRetryLine cause={`Couldn’t load ${name}’s history`} onRetry={history.refresh} className="justify-center" />
          </div>
        ) : (
          <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col justify-end gap-4 px-6 pb-4" aria-busy="true" aria-label="Loading conversation">
            <SkeletonLine className="ml-auto w-40" />
            <SkeletonLine className="w-64" />
            <SkeletonLine className="w-48" />
          </div>
        )
      ) : (
        <BotThread
          name={name}
          avatar={avatar}
          messages={shownMessages}
          pending={pending}
          live={live}
          emptyHint={archived || withoutPro ? undefined : `What should ${name} look into?`}
          onOpenFile={openFile}
          onOpenResult={withoutPro ? undefined : openResult}
          opening={opening}
          denied={denied}
          agent={own?.agent}
          retry={retry}
          signIn={signIn}
          onRetried={() => { if (showsRef.current) inputRef.current?.focus(); }}
        />
      )}
      <div className="mx-auto flex w-full max-w-3xl min-w-0 shrink-0 flex-col gap-2 px-6 pb-4">
        {history.data && (!online ? (
          // The card of a message that couldn't go out says it already.
          blocked?.blocker?.kind !== "offline" && <OfflineLine label={offlineLabel(history.updatedAt)} />
        ) : history.error && (
          <BotRetryLine cause="Couldn’t refresh" tone="yellow" onRetry={history.refresh} />
        ))}
        {noModel && !models.outdated && !saysDisconnected && !closed && !archived && (
          <BotRetryLine
            cause={noModel}
            tone={models.disconnected ? "yellow" : "red"}
            busy={models.busy}
            onRetry={models.refresh}
            action={models.disconnected ? (
              <Button type="button" variant="ghost" onClick={() => connectAgent(null)} data-bot-reconnect="">
                <PlugZap strokeWidth={1.5} />
                Reconnect
              </Button>
            ) : undefined}
          />
        )}
        {dock}
        {!closed && withoutPro ? (
          <ProEndedBar
            running={botIsBusy(activity) && !stopOverdue}
            stopping={!!stop}
            onStop={() => void requestStop()}
            onUpgrade={() => openUpgradeToPro(scope.organizationId)}
          />
        ) : !archived && (
          <BotComposer
            ref={inputRef}
            name={name}
            value={draft}
            onChange={setDraft}
            onSubmit={() => void (editing ? endEdit(true) : send(draft))}
            agent={shownModel?.agent ?? ""}
            modelSummary={summaryOf(shownModel)}
            modelMenu={modelMenu}
            running={botIsBusy(activity) && !stopOverdue}
            stopping={!!stop}
            onStop={() => void requestStop()}
            editing={!!editing}
            onCancelEdit={() => void endEdit(false)}
            closed={closed}
            onArrowUpEmpty={queue.length ? () => setSelectedRow(queue[queue.length - 1]!.id) : undefined}
            disabledReason={editing ? undefined
              : stopOverdue ? "Stop not confirmed. Check it first."
              : lifecycle === "paused" ? `${name} is paused. Resume to send.`
                : recoverHint ?? wakeReason ?? (blocked ? "Check the pending message first" : isUnsent(pending) ? "Sending the last message" : noModel)}
            hint={stopOverdue ? undefined : recoverHint}
          />
        )}
      </div>
      <FileDialog file={active && !closed ? file : null} onClose={() => setFile(null)} />
      <LifecycleConfirm
        kind={archiving ? "archive" : null}
        name={name}
        busy={busy === "archive"}
        onCancel={() => setArchiving(false)}
        onConfirm={() => void runAction("archive").finally(() => setArchiving(false))}
      />
    </div>
  );
}

/** Kept, or still on its way: it may come back, and there is room for one. */
const isUnsent = (pending: PendingSend | null): boolean => !!pending && pending.state !== "accepted";

/** Its answer may be lost: only the same request, with the same model, finds out. */
const repeatsItself = (blocker: SendBlocker | null): boolean => blocker?.kind === "unconfirmed" || blocker?.kind === "offline";

function blockerAction(
  blocker: SendBlocker,
  handlers: { retry: () => void; check: () => void; reconnect: () => void; review: () => void; noModel?: string },
): PendingAction | null {
  switch (blocker.kind) {
    // Sending is switched off in the service: a retry can only be refused again.
    case "unavailable": return null;
    case "unconfirmed": return { label: "Check again", icon: "check", onClick: handlers.check };
    case "offline": return { label: "Retry", icon: "retry", onClick: handlers.check };
    case "reconnect": return { label: "Reconnect", icon: "reconnect", onClick: handlers.reconnect };
    case "project": return { label: "Review", icon: "review", onClick: handlers.review };
    default: return { label: "Retry", icon: "retry", disabledReason: handlers.noModel, onClick: handlers.retry };
  }
}

/** The page identity: a still portrait and the name pill, which opens the
 * Bot's machine and model, and a legacy Bot's project. */
function BotIdentity({ scope, profile, profileError, onRetryProfile, name, avatar, activity, lifecycle, modelText }: {
  scope: BotsScope;
  profile: BotProfile | undefined;
  profileError: unknown;
  onRetryProfile: () => void;
  name: string;
  avatar: BotSummary["avatar"];
  activity: BotSummary["activity"];
  lifecycle: BotSummary["lifecycle"];
  modelText: string;
}) {
  const [open, setOpen] = useState(false);
  const legacyProjectId = typeof profile?.projectId === "string" ? profile.projectId : null;
  const projects = useBotProjects(scope, open && legacyProjectId !== null);
  const project = legacyProjectId ? projects.data?.projects.find((entry) => entry.id === legacyProjectId) : undefined;
  const projectFailed = !!legacyProjectId && projects.data === undefined && !!projects.readError;
  const machine = lifecycle === "archived" ? "Archived"
    : activity === "waking" ? "Waking up"
      : activity === "working" || activity === "idle" ? "Awake"
        : activity === "failed" ? "Needs attention"
          : "Asleep";
  return (
    <div className="flex shrink-0 flex-col items-center gap-2 pt-6 pb-2" data-bot-identity="">
      <BotAvatar avatar={avatar} size={44} motion="still" />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button type="button" variant="secondary" className="rounded-full px-3" data-bot-name-pill="">
            {name}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="center" className="flex w-72 flex-col gap-2 p-3" data-bot-details="">
          {!profile && (profileError ? (
            <div data-bot-profile-retry="">
              <BotRetryLine cause="Couldn’t load details" onRetry={onRetryProfile} small className="px-0" />
            </div>
          ) : (
            <div className="flex flex-col gap-2 py-0.5" aria-busy="true" aria-label={`Loading ${name}’s details`} data-bot-profile-loading="">
              <SkeletonLine className="w-40" />
            </div>
          ))}
          <dl className="m-0 grid grid-cols-3 gap-x-3 gap-y-2 text-xs leading-4.5">
            {legacyProjectId !== null && (
              <>
                <DetailRow label="Project" value={project?.name ?? (projects.data === undefined && !projectFailed && open ? "" : "Unavailable")} />
                <DetailRow
                  label="Repositories"
                  value={project ? project.repositories.map((repository) => repository.repository).join(", ") : ""}
                />
              </>
            )}
            <DetailRow label="Machine" value={`Cloud · ${machine}`} />
            <DetailRow label="Model" value={modelText} />
          </dl>
          {projectFailed && <BotRetryLine cause="Couldn’t load the project" onRetry={projects.refresh} small className="px-0" />}
        </PopoverContent>
      </Popover>
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <>
      <dt className="text-fg3">{label}</dt>
      <dd className={cn("text-fg1 col-span-2 m-0 min-w-0 break-words", !value && "text-fg3")}>
        {value || <SkeletonLine className="mt-1.5 w-24" />}
      </dd>
    </>
  );
}

/** A delivered report: untrusted Markdown, rendered sanitized and inert. */
function FileDialog({ file, onClose }: { file: { name: string; markdown: string } | null; onClose: () => void }) {
  const html = useMemo(() => (file ? renderMarkdown(file.markdown, { breaks: false, images: false }) : ""), [file]);
  return (
    <Dialog open={!!file} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size="lg" dismissable>
        <DialogHeader>
          <DialogTitle>{file?.name ?? ""}</DialogTitle>
        </DialogHeader>
        <DialogBody className="max-h-120 overflow-y-auto" data-zeros-root="">
          <LocalLinkHtml className="zeros-agent-md text-reading" html={html} />
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
