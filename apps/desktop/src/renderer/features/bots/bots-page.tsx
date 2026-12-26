// The Bots page: its own sidebar column (the Bots list and the selected
// Bot's sessions), and in the main area the selected Bot, All Bots, or the
// empty state. Bots exist only in a non-personal Cloud organization whose
// control plane serves them; everything is keyed by owner and organization.

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { EyeOff } from "lucide-react";

import type { BotProfile, BotSummary } from "../../platform/cloud-bots";
import { toast } from "../../shared/ui/primitives/elements";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { restoreOrganizationDestination } from "../../state/organization-navigation";
import { useWorkspaceDispatch } from "../../state/workspace-store";
import { useIsInternalUser } from "../settings/internal-features";
import { OrganizationSwitcher } from "../team/organization-switcher";
import { useActiveOrganizationContext } from "../team/team-store";
import { BotCreator } from "./bot-creator";
import { BotGeneral, lifecycleErrorText, runBotAction } from "./bot-general";
import { openBotResult, useCurrentGate } from "./bot-open";
import { forgetPendingSends } from "./bot-send";
import { BotView } from "./bot-view";
import { BotRetryLine } from "./bot-retry-line";
import { BotsDirectory } from "./bots-directory";
import { BotsEmpty } from "./bots-empty";
import { botSessions, errorText, isAccessLost, sidebarBots, type BotSessionRef } from "./bots-model";
import {
  clearBotsScope,
  forgetBot,
  refreshBot,
  scopeKey,
  useBotHistory,
  useBotProfile,
  useBotsList,
  useBotsOffered,
  useBotsScope,
  type BotsScope,
} from "./bots-data";
import { closeAllBots, forgetBotsScope, openAllBots, openBot, updateBotsNav, useBotsNav } from "./bots-nav";
import { BotsSidebar } from "./bots-sidebar";

// ── The sidebar column ──────────────────────────────────────────────
// The shell renders one Bots slot inside its sidebar column; the page portals
// its list there while it is the active page. Settings keeps its own slot.

let slot: HTMLElement | null = null;
const slotListeners = new Set<() => void>();
const setSlot = (element: HTMLElement | null) => {
  if (slot === element) return;
  slot = element;
  for (const listener of slotListeners) listener();
};
const subscribeSlot = (listener: () => void) => { slotListeners.add(listener); return () => { slotListeners.delete(listener); }; };

export function BotsSidebarSlot({ active }: { active: boolean }) {
  return <div ref={setSlot} data-bots-sidebar-slot="" className={active ? "absolute inset-0 flex min-w-0" : "hidden"} />;
}

export function useBotsSidebarSlot(): HTMLElement | null {
  return useSyncExternalStore(subscribeSlot, () => slot, () => null);
}

/** The rail shows Bots only once this organization's control plane lists them. */
export function useBotsAvailable(): boolean {
  const scope = useBotsScope();
  const list = useBotsList(scope);
  return !!scope && Array.isArray(list.data);
}

// ── The page ────────────────────────────────────────────────────────

export function BotsPage({ active }: { active: boolean }) {
  const scope = useBotsScope();
  const { organization } = useActiveOrganizationContext();
  const sidebarSlot = useBotsSidebarSlot();
  const dispatch = useWorkspaceDispatch();
  const onReconnect = useCallback(() => dispatch({ type: "SET_ACTIVE_PAGE", page: "settings" }), [dispatch]);
  const offered = useBotsOffered();
  const internalUser = useIsInternalUser();
  if (!offered) {
    return internalUser
      ? <PageMessage title="Bots are turned off" detail="Turn on Bots in Settings, under Internal." />
      : <PageMessage title="This page isn’t available" detail="Choose another page from the sidebar." />;
  }
  if (!scope) {
    return (
      <PageMessage title="Bots need a Cloud organization" detail="Switch to an organization with Cloud workspaces to use Bots." />
    );
  }
  return (
    <BotsPageContent
      key={scopeKey(scope)}
      scope={scope}
      organizationName={organization?.name ?? "this organization"}
      active={active}
      sidebarSlot={sidebarSlot}
      onReconnect={onReconnect}
    />
  );
}

export interface BotsPageContentProps {
  scope: BotsScope;
  organizationName: string;
  /** Only the active page follows its Bot, portals its sidebar and handles keys. */
  active: boolean;
  sidebarSlot: HTMLElement | null;
  /** An agent sign-in ended: open where it is reconnected. */
  onReconnect: () => void;
}

export function BotsPageContent({ scope, organizationName, active, sidebarSlot, onReconnect }: BotsPageContentProps) {
  const key = scopeKey(scope);
  const list = useBotsList(scope);
  const nav = useBotsNav(key);
  const [accessLost, setAccessLost] = useState(false);
  const [unarchiving, setUnarchiving] = useState<ReadonlySet<string>>(() => new Set());

  const bots = list.data ?? undefined;
  const listed = useMemo(() => (bots ? sidebarBots(bots) : undefined), [bots]);

  // A remembered or chosen Bot that is still listed; else the first active Bot.
  const selected: BotSummary | null = useMemo(() => {
    if (!bots) return null;
    return bots.find((bot) => bot.id === nav.selected) ?? listed?.[0] ?? null;
  }, [bots, listed, nav.selected]);
  const allOpen = nav.view === "all" || (!!bots && bots.length > 0 && !selected);

  // Prune a selection the list no longer has.
  useEffect(() => {
    if (!bots || !nav.selected || bots.some((bot) => bot.id === nav.selected)) return;
    updateBotsNav(key, { selected: listed?.[0]?.id ?? null });
  }, [bots, key, listed, nav.selected]);

  const loseAccess = useCallback(() => {
    clearBotsScope(scope);
    forgetBotsScope(key);
    forgetPendingSends(key.slice(0, -1));
    setAccessLost(true);
  }, [key, scope]);

  useEffect(() => {
    if (list.readError && isAccessLost(list.readError)) loseAccess();
  }, [list.readError, loseAccess]);

  const onGone = useCallback((reason: "access" | "missing") => {
    if (reason === "access") return loseAccess();
    if (selected) forgetBot(scope, selected.id);
  }, [loseAccess, scope, selected]);

  const sessionsSource = useBotHistory(scope, !allOpen ? selected?.id ?? null : null);
  const profile = useBotProfile(scope, !allOpen ? selected?.id ?? null : null);
  const sessions = useMemo(
    () => (sessionsSource.data ? botSessions(sessionsSource.data.messages) : undefined),
    [sessionsSource.data],
  );

  // Bound to the owner, organization, page and selected Bot the row was opened from.
  const gate = useCurrentGate(active && !allOpen, scope.userId, scope.organizationId, selected?.id ?? null);
  const openSession = useCallback((session: BotSessionRef) => {
    if (!selected) return;
    const isCurrent = gate();
    openBotResult(scope.organizationId, selected.id, session, isCurrent).catch((error) => {
      if (isCurrent()) toast.error(errorText(error, "Couldn’t open that session"));
    });
  }, [gate, scope.organizationId, selected]);

  const unarchive = useCallback(async (bot: BotSummary) => {
    setUnarchiving((set) => new Set(set).add(bot.id));
    try {
      await runBotAction(scope, bot.id, "restore", bot.revision);
    } catch (error) {
      toast.error(lifecycleErrorText(error, bot.name, "Couldn’t unarchive the Bot"));
    } finally {
      refreshBot(scope, bot.id);
      setUnarchiving((set) => { const next = new Set(set); next.delete(bot.id); return next; });
    }
  }, [scope]);

  const onCreated = useCallback((created: BotProfile) => {
    updateBotsNav(key, { creator: false, selected: created.id, view: "bot" });
  }, [key]);

  const toggleAll = () => {
    if (nav.view === "all") closeAllBots(key, (id) => !!bots?.some((bot) => bot.id === id));
    else openAllBots(key);
  };

  if (accessLost) {
    return (
      <PageMessage
        icon
        title={`You’re no longer in ${organizationName}`}
        detail="Its Bots and their history are hidden. Ask an admin to add you back."
        action={<OrganizationSwitcher variant="action" onOpenSettings={onReconnect} onOrganizationChanged={restoreOrganizationDestination} />}
      />
    );
  }
  if (list.data === null) {
    return <PageMessage title="Bots aren’t available here yet" detail={`${organizationName}’s Cloud doesn’t offer Bots.`} />;
  }

  const sidebar = (
    <BotsSidebar
      bots={bots}
      error={!bots && !!list.readError}
      refreshFailed={!!bots && !!list.error}
      onRetry={list.refresh}
      selectedId={selected?.id ?? null}
      allOpen={allOpen}
      onSelect={(id) => openBot(key, id)}
      onNew={() => updateBotsNav(key, { creator: true })}
      onToggleAll={toggleAll}
      sessions={sessions}
      sessionsError={!sessionsSource.data && !!sessionsSource.readError}
      onRetrySessions={sessionsSource.refresh}
      onOpenSession={openSession}
      agent={profile.data?.agent ?? null}
    />
  );

  let main;
  if (!bots) {
    main = list.readError ? (
      <div className="flex flex-1 items-center justify-center px-8">
        <BotRetryLine cause="Couldn’t load your Bots" onRetry={list.refresh} />
      </div>
    ) : (
      <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col items-center gap-3 pt-6" aria-busy="true" aria-label="Loading Bots">
        <div className="bg-bg2 size-11 rounded-2xl" aria-hidden="true" />
        <SkeletonLine className="w-24" />
      </div>
    );
  } else if (bots.length === 0) {
    main = (
      <div className="flex flex-1 items-center justify-center pb-12">
        <BotsEmpty onNew={() => updateBotsNav(key, { creator: true })} />
      </div>
    );
  } else if (allOpen || !selected) {
    main = (
      <div className="flex min-h-0 flex-1 overflow-y-auto">
        <BotsDirectory
          bots={bots}
          tab={nav.tab}
          query={nav.query}
          unarchiving={unarchiving}
          onTab={(tab) => updateBotsNav(key, { tab })}
          onQuery={(query) => updateBotsNav(key, { query })}
          onOpen={(id) => openBot(key, id)}
          onUnarchive={(bot) => void unarchive(bot)}
          onNew={() => updateBotsNav(key, { creator: true })}
          onClose={() => closeAllBots(key, (id) => bots.some((bot) => bot.id === id))}
        />
      </div>
    );
  } else {
    main = (
      <BotView
        key={selected.id}
        scope={scope}
        summary={selected}
        active={active}
        onOpenGeneral={() => updateBotsNav(key, { general: selected.id })}
        onReconnect={onReconnect}
        onGone={onGone}
      />
    );
  }

  return (
    <div className="bg-bg1 flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden" data-bots-page="">
      {active && sidebarSlot && createPortal(sidebar, sidebarSlot)}
      <div className="h-10 shrink-0" data-tauri-drag-region aria-hidden="true" />
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">{main}</div>
      <BotCreator
        scope={scope}
        open={active && nav.creator}
        onOpenChange={(open) => updateBotsNav(key, { creator: open })}
        onCreated={onCreated}
      />
      <BotGeneral
        scope={scope}
        botId={active ? nav.general : null}
        onOpenChange={(open) => { if (!open) updateBotsNav(key, { general: null }); }}
        onDeleted={(id) => updateBotsNav(key, {
          general: null,
          selected: listed?.find((bot) => bot.id !== id)?.id ?? null,
        })}
      />
    </div>
  );
}

function PageMessage({ title, detail, icon = false, action }: { title: string; detail: string; icon?: boolean; action?: ReactNode }) {
  return (
    <div className="bg-bg1 flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center gap-1 px-8 pb-12 text-center" data-bots-message="">
      {icon && <EyeOff className="text-fg3 mb-2 size-5" strokeWidth={1.5} aria-hidden="true" />}
      <h1 className="text-fg1 m-0 text-sm font-medium">{title}</h1>
      <p className="text-fg2 m-0 text-xs leading-4.5">{detail}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}
