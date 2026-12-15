// ──────────────────────────────────────────────────────────
// SlashCommandPicker — autocomplete for agent `available_commands`
// ──────────────────────────────────────────────────────────
//
// Slash commands are advertised by the agent session protocol
// `available_commands_update` notifications and live on
// `session.availableCommands`. Typing "/" at a word boundary
// opens this picker; selecting a command inserts "/<name> "
// and the user continues typing args (or hits Enter).
//
// The command itself is just text — the agent is responsible
// for recognising the "/" prefix. We don't extend the protocol;
// we just make the catalogue discoverable.
// ──────────────────────────────────────────────────────────

import { cn } from "../../shared/ui/cn";
import { Badge } from "../../shared/ui/primitives/badge";
import { PICKER_EMPTY_CLS, PICKER_HINT_CLS, PICKER_KIND_CLS, PICKER_LIST_CLS, PICKER_NAME_CLS, PICKER_ROW_CLS, PICKER_TAB_CLS, PICKER_TABS_CLS, PICKER_WRAP_CLS } from "./picker-recipe";
import React, { useEffect, useRef } from "react";
import type { AvailableCommand } from "../../platform/bridge/agent-events";
import { slashCommandKind } from "../../platform/bridge/agent-events";
import { matchesSlashTab, type SlashTab } from "./composer-editor/suggestion";
import { Button } from "../../shared/ui";
import { nameMatchIndexes } from "../../shared/lib/name-match";
import { MatchedText } from "../../shared/ui/matched-text";

// NOTE: the ranked filter (filterSlashCommands) lives in
// slash-command-filter.ts — exporting plain functions from this component
// module broke Vite React Fast Refresh (full reload on every edit, which
// visibly killed the open picker in dev). Keep this file components-only.

// ──────────────────────────────────────────────────────────
// Picker component
// ──────────────────────────────────────────────────────────

interface SlashCommandPickerProps {
  /** The full query-filtered list (ALL kinds). The active tab narrows this
   *  further for display + keyboard nav. */
  commands: AvailableCommand[];
  /** Agent id — used to tag terminal-kind commands with an "(opens terminal)"
   *  hint so the picker tells the user the command runs in a terminal. */
  agentId?: string | null;
  /** The typed / query; its matched letters are bold in each name. */
  query?: string;
  /** Active category tab. */
  slashTab: SlashTab;
  /** Switch tabs on click (keyboard Left/Right is handled in the store). */
  onTab: (tab: SlashTab) => void;
  /** Index INTO THE VISIBLE (tab-filtered) list. */
  highlightIndex: number;
  onHover: (index: number) => void;
  onPick: (command: AvailableCommand) => void;
  /** DOM id for the listbox; rows are `${listId}-${index}`. */
  listId?: string;
}

const SLASH_TABS: { id: SlashTab; label: string }[] = [
  { id: "all", label: "All" },
  { id: "commands", label: "Commands" },
  { id: "skills", label: "Skills" },
];

export function SlashCommandPicker({
  commands,
  agentId,
  query = "",
  slashTab,
  onTab,
  highlightIndex,
  onHover,
  onPick,
  listId,
}: SlashCommandPickerProps) {
  const listRef = useRef<HTMLDivElement>(null);

  // Keep the active item scrolled into view as arrow keys move the cursor.
  useEffect(() => {
    const node = listRef.current?.children[highlightIndex] as
      | HTMLElement
      | undefined;
    if (node) node.scrollIntoView({ block: "nearest" });
  }, [highlightIndex]);

  const menuWrap = PICKER_WRAP_CLS;
  // filterSlashCommands matches a run of the name; bold that run.
  const needle = query.trim().toLowerCase();
  const matches = (name: string): ReadonlySet<number> =>
    name.toLowerCase().length === name.length
      ? new Set(nameMatchIndexes(needle, name.toLowerCase(), false) ?? [])
      : new Set();

  // Per-tab counts off the query-filtered set, so each tab shows how many of
  // its kind match what the user typed. Items with no `kind` count as commands.
  const counts: Record<SlashTab, number> = {
    all: commands.length,
    commands: commands.filter((c) => (c.kind ?? "command") === "command").length,
    skills: commands.filter((c) => c.kind === "skill").length,
  };

  // The visible list for the active tab — must match the store's slashVisible()
  // so highlightIndex (kept by the store) lines up with what's rendered.
  const visible = commands.filter((c) => matchesSlashTab(c, slashTab));
  const codexSkillNames = agentId === "codex"
    ? new Set(commands.filter((c) => c.kind === "skill").map((c) => c.name))
    : null;

  const tabBar = (
    <div className={PICKER_TABS_CLS}>
      {SLASH_TABS.map((t) => {
        const active = t.id === slashTab;
        return (
          <Button
            key={t.id}
            type="button"
            variant="ghost"
            data-selected={active || undefined}
            // The chosen tab is Ghost's pressed state: the selected fill.
            aria-pressed={active}
            // mousedown beats the textarea blur (same as the rows below).
            onMouseDown={(e) => {
              e.preventDefault();
              onTab(t.id);
            }}
            // 24px tabs with 6px corners.
            className={cn(PICKER_TAB_CLS, !active && "text-fg2 hover:text-fg1")}
          >
            <span>{t.label}</span>
            <span className="text-fg3">{counts[t.id]}</span>
          </Button>
        );
      })}
    </div>
  );

  return (
    <div className={menuWrap}>
      {tabBar}
      {visible.length === 0 ? (
        <div className={PICKER_EMPTY_CLS}>
          {slashTab === "skills" ? "No skills match." : "No commands match."}
        </div>
      ) : (
        <div ref={listRef} id={listId} role="listbox" aria-label="Commands and skills" className={PICKER_LIST_CLS}>
          {visible.map((cmd, i) => {
            const active = i === highlightIndex;
            // Tell the user a command opens a terminal (Claude /mcp, /login, …).
            // Appended dynamically by kind so it covers both curated built-ins
            // and the SDK's discovered commands without baking it into the text.
            const isTerminal = cmd.kind !== "skill" && slashCommandKind(agentId, cmd.name) === "terminal";
            const description = isTerminal
              ? `${cmd.description ? `${cmd.description} ` : ""}(opens terminal)`
              : cmd.description;
            const isSkill = cmd.kind === "skill";
            return (
              <Button
                key={`${cmd.kind ?? "command"}:${cmd.name}`}
                variant="ghost"
                type="button"
                role="option"
                id={listId ? `${listId}-${i}` : undefined}
                aria-selected={active}
                tabIndex={-1}
                data-selected={active || undefined}
                onMouseEnter={() => onHover(i)}
                onMouseDown={(e) => {
                  // mousedown beats textarea blur.
                  e.preventDefault();
                  onPick(cmd);
                }}
                className={PICKER_ROW_CLS}
              >
                {/* Text "/" marker in place of an icon because the lucide Slash
                    glyph reads poorly. The command name drops its own
                    leading "/" since this marker already carries it. */}
                <span
                  className="flex h-3.5 w-3.5 shrink-0 items-center justify-center text-sm leading-none text-fg2"
                  aria-hidden="true"
                >
                  /
                </span>
                {/* One line: name then the description inline. */}
                <div className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className={PICKER_NAME_CLS}><MatchedText text={cmd.name} matches={matches(cmd.name)} /></span>
                  {description && <span className={PICKER_HINT_CLS}>{description}</span>}
                </div>
                {cmd.input && <span className={PICKER_KIND_CLS}>takes input</span>}
                {/* Skill badge — bordered bg1 chip at the row's end so the user
                    can tell a skill from a command at a glance, mirroring the
                    "takes input" affordance. */}
                {isSkill && <Badge variant="outline">skill</Badge>}
                {!isSkill && codexSkillNames?.has(cmd.name) && <Badge variant="outline">File prompt</Badge>}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
