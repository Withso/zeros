// The Bots column beside the rail: a plain Bots heading with New Bot and View
// all Bots, the owner's active and paused Bots, then the Sessions the selected
// Bot started. Archived Bots never appear here; they live in All Bots.

import { useId, useState } from "react";
import { Cloud, LayoutGrid, Plus } from "lucide-react";

import type { BotSummary } from "../../platform/cloud-bots";
import { cn } from "../../shared/ui/cn";
import { Surface } from "../../shared/ui/layout/surface";
import { Button } from "../../shared/ui/primitives/button";
import { IconButton } from "../../shared/ui/primitives/icon-button";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { Tooltip } from "../../shared/ui/primitives/tooltip";
import { SIDEBAR_GROUP_HEADER_CLS, SidebarGroupHeader } from "../../shell/sidebar-group-header";
import { SIDEBAR_ROW_ACTION_CLS } from "../../shell/sidebar-repository-header";
import {
  SIDEBAR_WORKSPACE_COMPACT_ROW_CLS,
  SIDEBAR_WORKSPACE_CONTENT_CLS,
  SIDEBAR_WORKSPACE_FLAT_INSET_CLS,
  SIDEBAR_WORKSPACE_OPEN_BUTTON_CLS,
  SIDEBAR_WORKSPACE_ROW_CLS,
} from "../../shell/sidebar-workspace-row";
import { AgentIcon } from "../agent/agent-icon";
import { formatCompactAge } from "../agent/format-age";
import { BotAvatar } from "./avatar";
import { sidebarWord, type BotSessionRef } from "./bots-model";
import { BotRetryLine } from "./bot-retry-line";

export interface BotsSidebarProps {
  /** Every Bot, archived ones too: they get no row, but an open one keeps its Sessions. */
  bots: readonly BotSummary[] | undefined;
  /** A first read failed: never shown as an empty list. */
  error: boolean;
  /** A refresh failed while the last list stays on screen. */
  refreshFailed: boolean;
  onRetry: () => void;
  selectedId: string | null;
  allOpen: boolean;
  onSelect: (id: string) => void;
  onNew: () => void;
  onToggleAll: () => void;
  /** The selected Bot's sessions; undefined while its history loads, null when it is closed to the owner. */
  sessions: readonly BotSessionRef[] | null | undefined;
  sessionsError: boolean;
  onRetrySessions: () => void;
  onOpenSession: ((session: BotSessionRef) => void) | undefined;
  /** The selected Bot's agent: its sessions carry that agent's mark. */
  agent: string | null;
}

export function BotsSidebar(props: BotsSidebarProps) {
  const { bots, selectedId, allOpen } = props;
  const sessionsId = useId();
  const [sessionsCollapsed, setSessionsCollapsed] = useState(false);
  const selected = !allOpen && selectedId ? bots?.find((bot) => bot.id === selectedId) ?? null : null;

  return (
    <Surface as="nav" kind="sidebar" aria-label="Bots" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-bots-sidebar="">
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-1 pb-2">
        <div className="flex flex-col gap-0.5">
          <div className={cn(SIDEBAR_GROUP_HEADER_CLS, "pl-2 text-fg3 hover:bg-transparent hover:text-fg3")} data-sidebar-section="bots">
            <h2 className="m-0 min-w-0 flex-1 truncate text-3xxs leading-4 font-medium">Bots</h2>
            <span className="flex shrink-0 items-center gap-0.5">
              <Tooltip label="New Bot" side="bottom">
                <IconButton type="button" size="compact" className={SIDEBAR_ROW_ACTION_CLS} label="New Bot" onClick={props.onNew} data-bots-new="">
                  <Plus strokeWidth={1.5} />
                </IconButton>
              </Tooltip>
              <Tooltip label="View all Bots" side="bottom">
                <IconButton
                  type="button"
                  size="compact"
                  className={cn(SIDEBAR_ROW_ACTION_CLS, "aria-pressed:bg-selected-bg aria-pressed:text-fg1")}
                  label="View all Bots"
                  aria-pressed={allOpen}
                  onClick={props.onToggleAll}
                  data-bots-all-toggle=""
                >
                  <LayoutGrid strokeWidth={1.5} />
                </IconButton>
              </Tooltip>
            </span>
          </div>
          <BotRows {...props} />
        </div>
        {selected && props.sessions !== null && (
          <div className="border-border1 mt-2 flex flex-col gap-0.5 border-t pt-2" data-bot-sessions="">
            <SidebarGroupHeader
              level="section"
              label="Sessions"
              count={props.sessions?.length || undefined}
              expanded={!sessionsCollapsed}
              controls={sessionsId}
              onToggle={() => setSessionsCollapsed((value) => !value)}
              data-sidebar-section="sessions"
            />
            <div id={sessionsId} role="group" aria-label="Sessions" className="flex flex-col gap-0.5" hidden={sessionsCollapsed}>
              <BotSessionRows {...props} />
            </div>
          </div>
        )}
      </div>
    </Surface>
  );
}

function BotRows({ bots, error, refreshFailed, onRetry, selectedId, allOpen, onSelect }: BotsSidebarProps) {
  if (bots === undefined) {
    if (error) return <BotRetryLine cause="Couldn’t load Bots" onRetry={onRetry} small />;
    return (
      <div aria-busy="true" aria-label="Loading Bots" className="flex flex-col gap-0.5">
        {[0, 1, 2].map((row) => (
          <div key={row} aria-hidden="true" className="flex h-7 items-center gap-2 pl-2">
            <span className="bg-fg1/5 size-4.5 rounded-sm" />
            <SkeletonLine className="w-20" />
          </div>
        ))}
      </div>
    );
  }
  const shown = bots.filter((bot) => bot.lifecycle !== "archived");
  return (
    <>
      {shown.length === 0 && bots.length > 0 && (
        <p className="text-fg3 m-0 px-2 pt-1 text-3xxs leading-4">No active Bots</p>
      )}
      {shown.map((bot) => (
        <BotRow key={bot.id} bot={bot} active={!allOpen && bot.id === selectedId} onSelect={onSelect} />
      ))}
      {refreshFailed && <BotRetryLine cause="Couldn’t refresh" tone="yellow" onRetry={onRetry} small />}
    </>
  );
}

function BotRow({ bot, active, onSelect }: { bot: BotSummary; active: boolean; onSelect: (id: string) => void }) {
  const word = sidebarWord(bot);
  return (
    <div
      className={cn(SIDEBAR_WORKSPACE_ROW_CLS, SIDEBAR_WORKSPACE_COMPACT_ROW_CLS, SIDEBAR_WORKSPACE_FLAT_INSET_CLS, "h-7")}
      data-active={active}
      data-sidebar-bot={bot.id}
    >
      <Button
        type="button"
        variant="ghost"
        className={SIDEBAR_WORKSPACE_OPEN_BUTTON_CLS}
        aria-label={word ? `${bot.name}, ${word.label}` : bot.name}
        aria-current={active ? "page" : undefined}
        onClick={() => onSelect(bot.id)}
      />
      <span className={SIDEBAR_WORKSPACE_CONTENT_CLS}>
        <BotAvatar avatar={bot.avatar} size={18} motion="still" />
        <span className="text-fg1 min-w-0 flex-1 truncate">{bot.name}</span>
        {word && (
          <span className={cn("shrink-0 text-3xxs leading-4", word.tone === "red" ? "text-red-text" : "text-fg3")}>{word.label}</span>
        )}
      </span>
    </div>
  );
}

function BotSessionRows({ sessions, sessionsError, onRetrySessions, onOpenSession, agent }: BotsSidebarProps) {
  if (!sessions) {
    if (sessionsError) return <BotRetryLine cause="Couldn’t load sessions" onRetry={onRetrySessions} small />;
    return (
      <div aria-busy="true" aria-label="Loading sessions" className="flex flex-col">
        {[0, 1].map((row) => (
          <div key={row} aria-hidden="true" className="flex items-start gap-2 py-1.5 pl-2">
            <span className="bg-fg1/5 mt-0.5 size-3.5 rounded-full" />
            <span className="flex flex-col gap-1.5 pt-0.5">
              <SkeletonLine className="w-36" />
              <SkeletonLine className="h-2.5 w-20" />
            </span>
          </div>
        ))}
      </div>
    );
  }
  if (sessions.length === 0) return <p className="text-fg3 m-0 px-2 pt-1 text-3xxs leading-4">No sessions yet</p>;
  return (
    <>
      {sessions.map((session) => (
        <BotSessionRow key={session.id} session={session} agent={agent} onOpen={onOpenSession} />
      ))}
    </>
  );
}

/** The ordinary Sessions row: the whole row opens the session; no Open pill. */
function BotSessionRow({ session, agent, onOpen }: { session: BotSessionRef; agent: string | null; onOpen: BotsSidebarProps["onOpenSession"] }) {
  const age = formatCompactAge(session.at);
  return (
    <div className="relative flex min-w-0 items-center" data-agents-row={session.id} data-bot-session="">
      {onOpen && (
        <Button
          type="button"
          variant="ghost"
          aria-label={`Open ${session.title}`}
          onClick={() => onOpen(session)}
          className="hover:bg-bg2-hover focus-visible:inset-ring focus-visible:inset-ring-accent absolute inset-0 size-full rounded-lg border-0 p-0 shadow-none focus-visible:outline-none"
        />
      )}
      <span className="pointer-events-none relative flex w-full min-w-0 items-center gap-2 px-2 py-1.5">
        <span className="flex h-4.5 w-4 shrink-0 items-center justify-center self-start" data-agents-lead="">
          <AgentIcon agentId={agent ?? ""} iconUrl={null} size={14} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-fg1 truncate text-xs leading-4.5">{session.title}</span>
          <span className="text-fg3 flex h-4 min-w-0 items-center gap-1.5 text-3xxs leading-4" data-agents-row-meta="">
            <span className="inline-flex size-3 shrink-0 items-center justify-center" data-agents-placement="cloud">
              <Cloud className="size-3" strokeWidth={1.5} role="img" aria-label="Cloud workspace" />
            </span>
            {age && <span className="shrink-0 tabular-nums">{age}</span>}
            {session.repository && (
              <>
                <span aria-hidden="true">·</span>
                <span className="min-w-0 truncate">{session.repository}</span>
              </>
            )}
          </span>
        </span>
      </span>
    </div>
  );
}
