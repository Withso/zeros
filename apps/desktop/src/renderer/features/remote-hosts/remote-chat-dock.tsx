import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { BotOff, Square } from "lucide-react";
import { parseRemoteScopedId, parseRemoteWorkspaceKey } from "@zeros/protocol/remote-host";
import { copyToClipboard } from "@/renderer/shared/lib/clipboard";
import { cn } from "@/renderer/shared/ui/cn";
import { COMPOSER_DOCK_FADE } from "@/renderer/shared/ui/composer-surface";
import { Button, IconButton, Textarea, Tooltip, TooltipProvider } from "@/renderer/shared/ui/primitives";
import { ComposerReplacementBar } from "../../shell/composer-replacement-bar";
import { PromptInput, PromptInputSubmit, toast } from "@/renderer/shared/ui/primitives/elements";
import type { RemoteChatChoice, RemoteQueuedMessage, RemoteQueueView } from "../../platform/bridge/remote-chat-queues";
import type { RemotePrompt } from "../../platform/bridge/remote-transcripts";
import { activeRemoteHostBridge } from "../../platform/bridge/remote-host-bridge";
import { onRemoteRouterChange } from "../../platform/bridge/remote-router";
import { REMOTE_UNSUPPORTED_MESSAGE, RemoteRefusedError } from "../../platform/bridge/remote-unavailable";
import { FOLLOW_UP_COMPOSER_PLACEHOLDER } from "../agent/composer-placeholder";
import { PlanModeFrame } from "../agent/composer-pills";
import { chooseForNewRemoteChat, isNewRemoteChat, useIsNewRemoteChat, useNewRemoteChoice } from "../../state/remote-new-chats";
import type { ChatThread } from "../../state/store";
import { useWorkspaceDispatch } from "../../state/workspace-store";
import { COMPOSER_SEND_CLS, COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS } from "../agent/composer-shell";
import { permissionModeShowsFrame } from "../agent/model-catalog";
import { canSwitchPristineChat } from "../agent/pristine-chat";
import { QueuedMessagesCard, type QueuedRowAction } from "../agent/queued-messages-card";
import { listenForStopTurnShortcut, STOP_TURN_ARIA_KEYSHORTCUTS, STOP_TURN_SHORTCUT } from "../agent/stop-turn-shortcut";
import { useOptionalAgentSessions } from "../agent/sessions-hooks";
import { useSessionsStore } from "../agent/sessions-store";
import type { AgentTextMessage } from "../agent/use-agent-session";
import { agentForNewChat, startChoice, startRemoteChat, readyAgents } from "./new-remote-chat";
import { RemoteApprovals } from "./remote-approvals";
import { currentRemoteMode, RemoteAgentPill, RemoteChatControls, useRemoteAgents } from "./remote-chat-controls";
import { CONNECTING, NOT_CONNECTED, pausedLabel, refusalText, senderLabel, TOO_LONG, waitingHere } from "./remote-chat-words";
import { remotePromptFits } from "./remote-create";
import { noAgentReady } from "./remote-model-picker";
import { useRemoteMachines } from "./remote-workspaces-sync";
import { useManagesAgents } from "./use-machine-page";

type Chat = Pick<ChatThread, "id" | "folder" | "agentId" | "title" | "sessionId" | "providerBinding">;

const EMPTY: RemoteQueueView = { messages: [], failed: [], paused: null, pausedHere: false, turnId: null };
const NOTHING = () => {};
const ONLY_DELETE = (): readonly QueuedRowAction[] => ["delete"];

const row = (operationId: string, text: string, state?: RemoteQueuedMessage["state"]): AgentTextMessage => ({
  id: operationId, kind: "text", role: "user", text, createdAt: 0, queued: true,
  ...(state === "uncertain" ? { queuedDelivery: "unconfirmed" as const } : {}),
});

/** Someone else's message is theirs to change. */
function actionsFor({ sender, state, held }: RemoteQueuedMessage): readonly QueuedRowAction[] {
  if (sender || state === "starting") return [];
  if (state === "unsent") return held ? ["delete"] : ["edit", "delete"];
  return state === "uncertain" ? ["delete", "send"] : ["delete"];
}

/**
 * The composer of a chat on another computer, and above it what waits there.
 * Every message is saved on this device first, so one can be written, changed
 * or taken back without a connection.
 */
export function RemoteChatDock({ chat, surfaceActive }: { chat: Chat; surfaceActive: boolean }) {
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
  /** By their rights in this repository now, from where Create reads them. */
  const mayRun = useSyncExternalStore(useCallback(listener => {
    const stops = [onRemoteRouterChange(listener), bridge?.rows.subscribe(listener)];
    return () => { for (const stop of stops) stop?.(); };
  }, [bridge]), () => {
    const workspaceId = parseRemoteWorkspaceKey(chat.folder)?.workspaceId, grant = bridge?.host(hostId)?.grant.repositories;
    const repositoryId = bridge?.rows.view().find(row => row.hostId === hostId && row.workspaceId === workspaceId)?.repository.repositoryId;
    const rights = repositoryId === undefined ? undefined : grant?.[repositoryId];
    return !rights || rights.includes("run-agent");
  }, () => true);

  const [text, setText] = useState(() => queues?.drafts.get(chatId) ?? "");
  const [editing, setEditing] = useState<{ id: string; draft: string } | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [returnedCollapsed, setReturnedCollapsed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const dock = useRef<HTMLDivElement>(null), input = useRef<HTMLTextAreaElement>(null);

  const draft = editing ? editing.draft : text;
  useEffect(() => {
    if (draft) queues?.drafts.set(chatId, draft);
    else queues?.drafts.delete(chatId);
  }, [chatId, draft, queues]);

  const { messages, failed, turnId } = view;
  const rows = useMemo(() => messages.map(message => row(message.operationId, message.text, message.state)), [messages]);
  const returned = useMemo(() => failed.map(message => row(message.operationId, message.text)), [failed]);
  const named = (id: string) => messages.find(message => message.operationId === id);
  const actionsOf = (id: string) => {
    const message = named(id);
    // Without the box there is nowhere to change one, and nobody to send it to.
    return message ? actionsFor(message).filter(action => mayRun || action === "delete") : [];
  };

  // The host gives a chat nobody named no title.
  const started = useSessionsStore(state => !canSwitchPristineChat({ ...chat, title: chat.title || "Untitled" }, state.sessions[chatId])) || messages.length > 0;
  const dispatch = useWorkspaceDispatch(), sessions = useOptionalAgentSessions();
  const agents = useRemoteAgents(surfaceActive && (isNew || view.choice) ? hostId : null);
  const ready = useMemo(() => readyAgents(agents), [agents]), manages = useManagesAgents(isNew ? hostId : null, surfaceActive);
  const agent = isNew ? agentForNewChat(ready, agentId) : agents?.agents.find(row => row.provider === agentId) ?? null;
  const firstChoice = useNewRemoteChoice(chatId);
  const choice = useMemo(() => !isNew ? view.choice : agent ? startChoice(agent, firstChoice) : firstChoice, [agent, firstChoice, isNew, view.choice]);
  const choose = useCallback((change: Partial<RemoteChatChoice>) => void queues?.choose(chatId, change)
    .catch(error => toast.error(refusalText(error instanceof RemoteRefusedError ? error.reason : undefined))), [chatId, queues]);

  const editable = !editing || messages.some(message => message.operationId === editing.id && message.state === "unsent");
  useEffect(() => {
    if (!editing || editable || busy) return;
    setText(editing.draft);
    setEditing(null);
    toast.info(refusalText("superseded"));
  }, [busy, editable, editing]);
  useEffect(() => {
    if (selected && !messages.some(message => message.operationId === selected)) setSelected(null);
  }, [messages, selected]);

  const attempt = async (work: () => Promise<unknown> | undefined): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (error) {
      toast.error(refusalText(error instanceof RemoteRefusedError ? error.reason : undefined));
      return false;
    }
  };

  const submit = async () => {
    if (busy || !text.trim()) return;
    // Right after the app's start. What was typed stays in the box.
    if (!queues) return void toast.info(CONNECTING);
    if (!remotePromptFits(text)) return void toast.error(TOO_LONG);
    if (isNew && !connected) return void toast.error(NOT_CONNECTED);
    if (isNew && !agent) return;
    setBusy(true);
    const saved = await attempt(async () => {
      if (agent && isNewRemoteChat(chatId)) {
        await startRemoteChat(chat, agent, text, dispatch);
        void sessions?.hydrateChat(chatId).catch(NOTHING);
      }
      await queues.act(chatId, {
        do: "save", operationId: editing?.id ?? crypto.randomUUID(), text,
        // An edited message keeps the mode and model it was written with.
        ...(!editing && choice),
      });
    });
    setBusy(false);
    if (!saved) return;
    setText(editing?.draft ?? "");
    setEditing(null);
  };
  const edit = (id: string) => {
    const message = named(id);
    if (!message || !actionsOf(id).includes("edit")) return;
    setEditing({ id, draft });
    setText(message.text);
    setSelected(null);
    input.current?.focus();
  };
  const stopEditing = () => {
    if (editing) setText(editing.draft);
    setEditing(null);
  };
  const remove = (id: string) => {
    const message = named(id);
    if (!queues || !message || !actionsFor(message).includes("delete")) return;
    if (editing?.id === id) stopEditing();
    void attempt(() => queues.act(chatId, { do: message.state === "uncertain" ? "dismiss" : "cancel", operationId: id }));
  };
  const retry = (id: string) => void attempt(() => queues?.act(chatId, { do: "retry", operationId: id }));
  /** One that came back is a new message: the host already settled the old one. */
  const sendAgain = (id: string) => void attempt(async () => {
    const message = failed.find(item => item.operationId === id);
    if (!queues || !message) return;
    await queues.act(chatId, { do: "save", operationId: crypto.randomUUID(), text: message.text, ...view.choice });
    await queues.act(chatId, { do: "dismiss", operationId: id });
  });
  const editAgain = (id: string) => {
    const message = failed.find(item => item.operationId === id);
    if (!queues || !message || text.trim()) return;
    setText(message.text);
    input.current?.focus();
    void attempt(() => queues.act(chatId, { do: "dismiss", operationId: id }));
  };
  const copy = (id: string) => {
    const message = named(id) ?? failed.find(item => item.operationId === id);
    if (!message) return;
    copyToClipboard(message.text);
    setCopied(id);
  };
  const stop = () => void attempt(() => queues?.stop(chatId));

  const stopRef = useRef(NOTHING), running = useRef(false);
  stopRef.current = stop;
  running.current = turnId !== null;
  useEffect(() => surfaceActive ? listenForStopTurnShortcut({
    owner: () => dock.current?.closest("[data-zeros-root]") ?? null, canStop: () => running.current, stop: () => stopRef.current(),
  }) : undefined, [surfaceActive]);

  const cycle = useRef<(() => boolean) | null>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    const at = rows.findIndex(message => message.id === selected);
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    const take = (action?: () => void) => {
      event.preventDefault();
      action?.();
    };
    if (selected && at >= 0) {
      if (event.key === "ArrowUp" && plain) return take(() => setSelected(rows[Math.max(0, at - 1)]!.id));
      if (event.key === "ArrowDown" && plain) return take(() => setSelected(rows[at + 1]?.id ?? null));
      if (event.key === "Escape") return take(() => setSelected(null));
      if (event.key === "Backspace" && plain) return take(() => remove(selected));
      if (event.key === "c" && (event.metaKey || event.ctrlKey)) return take(() => copy(selected));
      if (event.key === "Enter" && plain) return take(() => edit(selected));
      if (event.key.length === 1) setSelected(null);
      return;
    }
    if (event.key === "Tab" && event.shiftKey && cycle.current?.()) return take();
    if (event.key === "Escape" && editing) return take(stopEditing);
    if (event.key === "Enter" && plain) return take(() => void submit());
    const { selectionStart, selectionEnd, value } = event.currentTarget;
    if (event.key === "ArrowUp" && plain && !editing && !collapsed && rows.length && selectionStart === selectionEnd && !value.slice(0, selectionStart).includes("\n"))
      take(() => setSelected(rows.at(-1)!.id));
  };

  /** Takes the paste or drop only when it carries files, and says why they stay out. */
  const refuseFiles = (event: ClipboardEvent | DragEvent, data: DataTransfer | null) => {
    if (!data?.types.includes("Files")) return;
    event.preventDefault();
    if (event.type !== "dragover") toast.info(REMOTE_UNSUPPORTED_MESSAGE);
  };

  const empty = !text.trim();
  const guarded = !!choice && !!agent && permissionModeShowsFrame(agent.provider, currentRemoteMode(agent, choice));
  const sendLabel = editing ? "Save queued message" : "Send message";
  const noAgent = isNew && connected && !!agents && !agent ? noAgentReady(agents.agents, host, manages) : undefined;
  return (
    <TooltipProvider>
      <div ref={dock} data-remote-chat-dock="" className={cn("relative mx-auto box-border flex w-full max-w-(--chat-column) min-w-0 shrink-0 flex-col gap-2 px-7", mayRun && "pb-4")}>
        <div aria-hidden="true" data-composer-dock-fade="" className={COMPOSER_DOCK_FADE} />
        <QueuedMessagesCard
          messages={returned} notSent selectedId={null} editingId={null} collapsed={returnedCollapsed} onToggleCollapsed={() => setReturnedCollapsed(value => !value)}
          statusMessage={view.problem === undefined ? undefined : refusalText(view.problem)}
          onEdit={editAgain} onSaveEdit={NOTHING} saveDisabled
          onDelete={id => void attempt(() => queues?.act(chatId, { do: "dismiss", operationId: id }))}
          onSendNow={sendAgain} onCopy={copy} copiedId={copied} actionsOf={mayRun ? undefined : ONLY_DELETE}
          steeringSupported streaming={false} active={surfaceActive} agentName=""
        />
        <QueuedMessagesCard
          messages={rows} selectedId={selected} editingId={editing?.id ?? null}
          collapsed={collapsed} onToggleCollapsed={() => setCollapsed(value => !value)} onSelect={setSelected}
          onEdit={edit} onSaveEdit={() => void submit()} saveDisabled={empty || busy}
          onDelete={remove} onSendNow={retry} onCopy={copy} copiedId={copied}
          steeringSupported streaming={false} active={surfaceActive} agentName=""
          paused={view.paused !== null} pausedLabel={pausedLabel(view, host)}
          onResume={view.paused && connected ? () => void attempt(() => queues?.resume(chatId)) : undefined}
          senderOf={id => { const message = named(id); return message ? senderLabel(message) : ""; }}
          actionsOf={actionsOf} statusMessage={waitingHere(view, host, connected, machine)}
        />
        <RemoteApprovals chatId={chatId} surfaceActive={surfaceActive} />
        {mayRun && (
          <div className={cn("relative flex w-full min-w-0 flex-col border px-3.5 py-3", COMPOSER_SURFACE_CLS, COMPOSER_SURFACE_RADIUS, guarded && "border-transparent")}
            onDragOver={event => refuseFiles(event.nativeEvent, event.dataTransfer)} onDrop={event => refuseFiles(event.nativeEvent, event.dataTransfer)}
            onPaste={event => refuseFiles(event.nativeEvent, event.clipboardData)}>
            {guarded && <PlanModeFrame />}
            <PromptInput onSubmit={event => { event.preventDefault(); void submit(); }}>
              {editing && (
                <div className="bg-bg1-raised-hover text-fg1 -mx-2 mb-1 flex min-h-8 items-center justify-between gap-2 rounded-lg pr-1 pl-2 text-xs leading-4.5">
                  <span>Editing queued message</span>
                  <Button type="button" variant="ghost" size="compact" onClick={stopEditing}>Cancel</Button>
                </div>
              )}
              <Textarea
                ref={input} appearance="bare" className="max-h-60 min-h-12" rows={1} value={text} placeholder={started ? FOLLOW_UP_COMPOSER_PLACEHOLDER : "What do you want to work on?"} aria-label="Message"
                readOnly={busy} onChange={event => setText(event.target.value)} onKeyDown={onKeyDown}
              />
              <div data-permission-feedback-boundary="" className="flex items-center gap-1 pt-1">
                {isNew && agent && (
                  <RemoteAgentPill
                    agents={ready} agent={agent} disabled={!connected || busy} onOpen={() => void bridge?.agentLists.refresh(hostId)} onCloseFocus={() => input.current?.focus()}
                    onChoose={provider => {
                      dispatch({ type: "UPDATE_CHAT_SETTINGS", id: chatId, updates: { agentId: provider } });
                      // Another agent has other modes and models.
                      if (provider !== agent.provider) chooseForNewRemoteChat(chatId, null);
                    }}
                  />
                )}
                {choice && agent && (
                  <RemoteChatControls
                    agent={agent} choice={choice} named={isNew} disabled={!connected || (isNew && busy)} cycleRef={cycle}
                    onChoose={isNew ? change => chooseForNewRemoteChat(chatId, change) : choose}
                    onOpen={() => void bridge?.agentLists.refresh(hostId)} onCloseFocus={() => input.current?.focus()}
                  />
                )}
                <div data-composer-toolbar-actions="" className="ml-auto flex items-center gap-1">
                  {turnId !== null && (
                    <Tooltip label={connected ? "Stop" : NOT_CONNECTED} shortcut={connected ? STOP_TURN_SHORTCUT : undefined}>
                      <IconButton type="button" size="compact" label="Stop agent" aria-keyshortcuts={STOP_TURN_ARIA_KEYSHORTCUTS} aria-disabled={!connected || undefined} onClick={connected ? stop : undefined}>
                        <Square className="size-3" />
                      </IconButton>
                    </Tooltip>
                  )}
                  <Tooltip label={noAgent ?? sendLabel} shortcut={noAgent ? undefined : "↵"}>
                    <PromptInputSubmit aria-label={sendLabel} aria-keyshortcuts="Enter" aria-disabled={!!noAgent || undefined} disabled={!noAgent && (empty || busy || (isNew && connected && !agent))} className={COMPOSER_SEND_CLS} />
                  </Tooltip>
                </div>
              </div>
            </PromptInput>
          </div>
        )}
      </div>
      {!mayRun && <ComposerReplacementBar icon={<BotOff className="text-fg2 size-4 shrink-0" aria-hidden />} message={`You can’t run agents on ${host}.`} cardProps={{ "data-remote-no-agents": "" }} />}
    </TooltipProvider>
  );
}
