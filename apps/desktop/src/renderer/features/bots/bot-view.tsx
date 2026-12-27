// One Bot in the main area: its identity at the top, the private
// conversation, and the dock above the composer. Reading never wakes the
// Bot; only an accepted Send can. Lifecycle writes carry the Bot's revision
// and refetch everything they affect.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ServerCrash, Settings, TriangleAlert } from "lucide-react";

import {
  getBotFile,
  removeBotQueueItem,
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
import { ControlPlaneError } from "../team/control-plane";
import { BotAvatar } from "./avatar";
import { PausedLine, PendingCard, RestoreBar, blockerLead, type PendingAction, type PendingRow } from "./bot-dock";
import { BotComposer } from "./bot-composer";
import { BotRetryLine } from "./bot-retry-line";
import { discardPendingSend, sendToBot, settlePendingSend, takePendingSend, usePendingSend } from "./bot-send";
import { BotThread } from "./bot-thread";
import { openBotResult, useCurrentGate } from "./bot-open";
import { LifecycleConfirm, lifecycleErrorText, runBotAction } from "./bot-general";
import { mergeDrafts, QueueEdit, type QueueEditDeps } from "./bot-queue-edit";
import {
  blockerTitle,
  dockKind,
  recoveryOf,
  retryableTurn,
  botIsBusy,
  errorText,
  liveActivity,
  profileModelSummary,
  queueAction,
  queueCountLabel,
  wakeFailed,
  type SendBlocker,
} from "./bots-model";
import { botHistoryCache, botKey, botProfileCache, readWholeHistory, refreshBot, rereadBot, useBotHistory, useBotOptions, useBotProfile, useBotProjects, useWatchBot, type BotsScope } from "./bots-data";
import { botDraft, setBotDraft } from "./bots-nav";
import { useBotModelChange } from "./use-bot-model-change";

const NO_MESSAGES: BotMessage[] = [];

export interface BotViewProps {
  scope: BotsScope;
  summary: BotSummary;
  active: boolean;
  onOpenGeneral: () => void;
  onReconnect: () => void;
  /** A read reported lost access or a deleted Bot. */
  onGone: (reason: "access" | "missing") => void;
}

export function BotView({ scope, summary, active, onOpenGeneral, onReconnect, onGone }: BotViewProps) {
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

  const setDraft = useCallback((text: string) => {
    setDraftState(text);
    setBotDraft(key, text);
  }, [key]);

  const lifecycle = history.data?.lifecycle ?? summary.lifecycle;
  const activity = history.data?.activity ?? summary.activity;
  // Lifecycle writes carry the confirmed profile revision, never a guess at a newer one.
  const revision = profile.data?.revision ?? summary.revision;
  const queue = history.data?.queue ?? [];
  const messages = history.data?.messages ?? NO_MESSAGES;
  const archived = lifecycle === "archived";
  const recovery = recoveryOf(history.data);
  // The request the machine didn't come up for. It may still come up; one that is gone needs a new one, so Recover says that instead.
  const last = messages[messages.length - 1];
  const unanswered = lifecycle === "active" && recovery !== "replace" && wakeFailed(history.data) &&
    last?.role === "user" && wakeFailed(last) ? last : null;
  const didntWake = !!unanswered;
  // A paused Bot, a lost machine and one that didn't wake refuse new sends: the draft stays editable until Resume, Recover or Retry.
  const refusesSendRef = useRef(false);
  refusesSendRef.current = lifecycle === "paused" || recovery !== null || didntWake;

  const readError = profile.readError ?? history.readError;
  useEffect(() => {
    if (!readError) return;
    const status = (readError as { status?: number }).status;
    if (status === 401 || status === 403) onGone("access");
    else if (status === 404) onGone("missing");
  }, [onGone, readError]);

  // An accepted send stays as a bubble until history carries it.
  useEffect(() => {
    if (!history.data) return;
    const ids = new Set(history.data.messages.map((message) => message.id));
    const newestUser = [...history.data.messages].reverse().find((message) => message.role === "user");
    settlePendingSend(key, ids, newestUser?.text ?? null);
  }, [history.data, key]);

  const refresh = useCallback(() => refreshBot(scope, id), [id, scope]);
  const gate = useCurrentGate(active, scope.userId, scope.organizationId, id);
  // Leaving the page closes what this Bot opened over it.
  useEffect(() => { if (!active) { setFile(null); setArchiving(false); } }, [active]);

  const runAction = useCallback(async (action: BotAction) => {
    setBusy(action);
    try {
      await runBotAction(scope, id, action, revision);
    } catch (error) {
      toast.error(lifecycleErrorText(error, profile.data?.name ?? summary.name, action === "stop" ? "Couldn’t stop" : "Couldn’t update the Bot"));
    } finally {
      // Every lifecycle change advances the revision: read the Bot again either way.
      refresh();
      setBusy(null);
    }
  }, [id, profile.data?.name, refresh, revision, scope, summary.name]);

  const { choice, change: changeModel, saving: savingModel } = useBotModelChange(scope, profile.data);

  /** The service sends the named request again, once; this window never sends it. */
  const retryingRef = useRef(false);
  const retryWake = useCallback(async (messageId: string) => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setBusy("recover");
    // A model chosen just before counts for this request too. Its save moved the revision on; if it's refused, nothing starts.
    if (savingModel.current && !await savingModel.current) {
      retryingRef.current = false;
      setBusy(null);
      return;
    }
    const current = botProfileCache.peekSnapshot(key).data?.revision ?? revision;
    const failed = await retryBotWake(scope.organizationId, id, current, messageId).then(() => null, (error: unknown) => ({ error }));
    // Read what happened before anything is offered again: an answer may be lost, or another window was first.
    const fresh = await rereadBot(scope, id);
    if (!fresh) refresh();
    if (failed && (!fresh || wakeFailed(fresh))) {
      const botName = profile.data?.name ?? summary.name;
      // A service that doesn't know this Retry answers 400, in words for developers.
      const error = failed.error instanceof ControlPlaneError && failed.error.status === 400 ? null : failed.error;
      toast.error(lifecycleErrorText(error, botName, `Couldn’t wake ${botName}`));
    }
    retryingRef.current = false;
    setBusy(null);
  }, [id, key, profile.data?.name, refresh, revision, savingModel, scope, summary.name]);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const waitingToSend = useRef(false);
  const send = useCallback(async (text: string, retry?: "same-key" | "new-key", options: { keepDraft?: boolean } = {}) => {
    if (refusesSendRef.current || waitingToSend.current) return;
    if (savingModel.current) {
      // A model chosen just before counts for this message. If it's refused, the text stays in the field.
      waitingToSend.current = true;
      const saved = await savingModel.current;
      waitingToSend.current = false;
      if (!saved || refusesSendRef.current) return;
    }
    // What was typed while the message waited stays.
    if (!retry && !options.keepDraft) setDraft(draftRef.current.startsWith(text) ? draftRef.current.slice(text.length).trimStart() : draftRef.current);
    await sendToBot(scope.organizationId, id, key, text, retry ? { retry } : {});
    // Dispatch advances the Bot's revision even when the send is refused.
    refresh();
  }, [id, key, refresh, savingModel, scope.organizationId, setDraft]);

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

  // ── Editing a queued message ──
  const editRef = useRef<QueueEdit | null>(null);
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
      if (isCurrent()) setFile(loaded);
    } catch (error) {
      if (isCurrent()) toast.error(errorText(error, "Couldn’t open that file"));
    } finally {
      setOpening((set) => { const next = new Set(set); next.delete(fileId); return next; });
    }
  }, [gate, id, scope.organizationId]);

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

  const live = liveActivity({ lifecycle, activity, activityLabel: (history.data as { activityLabel?: string | null } | undefined)?.activityLabel ?? null });
  const name = profile.data?.name ?? summary.name;
  const avatar = profile.data?.avatar ?? summary.avatar;
  const modelText = choice ? profileModelSummary(choice.agent, choice.model, choice.effort, choice.fast) : "";
  // The model changes between requests, within the Bot's agent, and only where the service can do it. That includes
  // a Bot that didn't wake: Retry then uses the new one. The service refuses it while a message waits.
  const options = useBotOptions(archived ? null : scope).data;
  const agentOptions = useMemo(() => {
    const own = options?.modelChange ? options.agents.filter((entry) => entry.id === profile.data?.agent) : [];
    return own.length ? { agents: own } : null;
  }, [options, profile.data?.agent]);
  const modelMenu = choice && agentOptions ? {
    options: agentOptions,
    choice,
    onChange: changeModel,
    disabled: lifecycle !== "active" || busy !== null || botIsBusy(activity) || queue.length > 0 ||
      (!!pending && pending.state !== "blocked"),
  } : null;

  // ── Dock: one surface above the composer (bots-model dockKind) ──
  const blocked = pending?.state === "blocked" && pending.blocker ? pending : null;
  const kind = dockKind({ lifecycle, blocked: !!blocked, recovery, wakeFailed: didntWake, queueLength: queue.length });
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
  const queueRows: PendingRow[] = queue.map((item) => ({ id: item.id, text: item.text, editable: true }));
  const rowHandlers = {
    editingId: editing?.id ?? null,
    selectedId: selectedRow,
    onSelect: setSelectedRow,
    onEdit: startEdit,
    onSaveEdit: () => void endEdit(true),
    onCancelEdit: () => void endEdit(false),
    onDelete: removeItem,
  };
  // A message a blocker kept heads the queue in every card. While another row
  // is edited it stays put: taking it back would mix it into that row's text.
  const keptRows: PendingRow[] = blocked
    ? [{ id: "held", text: blocked.text, editable: !editing && blocked.blocker?.kind !== "unconfirmed" }, ...queueRows]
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
  // It stands in the card, not in the conversation. The service can neither change nor delete it.
  const shownMessages = useMemo(() => (unanswered ? messages.slice(0, -1) : messages), [messages, unanswered]);
  let dock: ReactNode = null;
  if (kind === "restore") {
    dock = <RestoreBar name={name} busy={busy === "restore"} onRestore={() => void runAction("restore")} />;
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
          reconnect: onReconnect,
          review: onOpenGeneral,
        })}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "wake" && unanswered) {
    dock = (
      <PendingCard
        kind="wake"
        title={`${name} didn’t wake`}
        lead={<TriangleAlert className="text-red-text size-3.5" strokeWidth={1.5} aria-hidden="true" />}
        rows={[{ id: unanswered.id, text: unanswered.text, editable: false }, ...keptRows]}
        // A machine that can't be started again leaves nothing to offer here.
        action={recovery ? {
          label: "Retry",
          icon: "retry",
          busy: busy === "recover",
          disabledReason: editingReason,
          onClick: () => void retryWake(unanswered.id),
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
    const pendingAction: PendingAction | null = action === "resume" || lifecycle === "paused"
      ? { label: "Resume", icon: "resume", busy: busy === "resume", onClick: () => void runAction("resume") }
      : action === "send"
        ? {
            label: "Send",
            icon: "send",
            busy: busy === "send-queue",
            disabledReason: editingReason,
            onClick: () => {
              setBusy("send-queue");
              void queueWrite("Couldn’t send", () => sendBotQueueItem(scope.organizationId, id, first.id, first.revision))
                .finally(() => setBusy(null));
            },
          }
        : null;
    dock = (
      <PendingCard
        kind="queue"
        title={queueCountLabel(keptRows.length)}
        rows={keptRows}
        action={pendingAction}
        {...keptRowHandlers}
      />
    );
  } else if (kind === "paused") {
    dock = <PausedLine busy={busy === "resume"} onResume={() => void runAction("resume")} />;
  }

  // A turn that ended without an answer on a healthy machine: its outcome note
  // in the thread carries Retry, which sends the request again as a new send.
  const retry = retryableTurn(messages, { lifecycle, activity, queueLength: queue.length, recovery, pending: !!pending || didntWake });

  const recoverHint = recovery && !didntWake ? "Recover to send" : undefined;
  const wakeReason = didntWake ? `${name} didn’t wake.${recovery ? " Retry to send." : ""}` : undefined;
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
      <BotIdentity scope={scope} profile={profile.data} profileError={profile.readError} onRetryProfile={profile.refresh} name={name} avatar={avatar} activity={activity} lifecycle={lifecycle} modelText={modelText} />
      {firstLoad ? (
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
          emptyHint={archived ? undefined : `What should ${name} look into?`}
          onOpenFile={openFile}
          onOpenResult={openResult}
          opening={opening}
          retry={retry ? { messageId: retry.messageId, onRetry: () => void send(retry.text, undefined, { keepDraft: true }) } : null}
        />
      )}
      <div className="mx-auto flex w-full max-w-3xl min-w-0 shrink-0 flex-col gap-2 px-6 pb-4">
        {history.data && history.error && (
          <BotRetryLine cause="Couldn’t refresh" tone="yellow" onRetry={history.refresh} />
        )}
        {dock}
        {!archived && (
          <BotComposer
            ref={inputRef}
            name={name}
            value={draft}
            onChange={setDraft}
            onSubmit={() => void (editing ? endEdit(true) : send(draft))}
            agent={profile.data?.agent ?? ""}
            modelSummary={modelText}
            modelMenu={modelMenu}
            running={botIsBusy(activity)}
            stopping={busy === "stop"}
            onStop={() => void runAction("stop")}
            editing={!!editing}
            onCancelEdit={() => void endEdit(false)}
            onArrowUpEmpty={queue.length ? () => setSelectedRow(queue[queue.length - 1]!.id) : undefined}
            disabledReason={editing ? undefined
              : lifecycle === "paused" ? `${name} is paused. Resume to send.`
                : recoverHint ?? wakeReason ?? (blocked?.blocker?.kind === "unconfirmed" ? "Check the pending message first" : undefined)}
            hint={recoverHint}
          />
        )}
      </div>
      <FileDialog file={active ? file : null} onClose={() => setFile(null)} />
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

function blockerAction(
  blocker: SendBlocker,
  handlers: { retry: () => void; check: () => void; reconnect: () => void; review: () => void },
): PendingAction | null {
  switch (blocker.kind) {
    // Sending is switched off in the service: a retry can only be refused again.
    case "unavailable": return null;
    case "unconfirmed": return { label: "Check again", icon: "check", onClick: handlers.check };
    case "offline": return { label: "Retry", icon: "retry", onClick: handlers.check };
    case "reconnect": return { label: "Reconnect", icon: "reconnect", onClick: handlers.reconnect };
    case "project": return { label: "Review", icon: "review", onClick: handlers.review };
    default: return { label: "Retry", icon: "retry", onClick: handlers.retry };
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
