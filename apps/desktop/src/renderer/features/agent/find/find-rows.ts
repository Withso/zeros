// The loaded chat as find reads it: every row in the order the page shows it,
// each with its words. Built from the same turns, so folded, deferred and
// scrolled away rows count too.

import type { FindQuery } from "@/renderer/shared/lib/find-query";
import { partitionTurnSequence } from "../turn-partition";
import { groupMessagesIntoTurns, turnKey, type Turn } from "../turn-grouping";
import { transcriptParentId } from "../transcript-parent";
import type { AgentMessage, AgentToolMessage } from "../use-agent-session";
import { workingFeedEvents } from "../working-group";
import { resolveRenderer } from "../renderers/registry";
import { agentReportText } from "../renderers/subagent";
import { reportInChildren, SubagentCard } from "../renderers/tool-subagent";
import type { FindSteps } from "../next/chat/steps/step-find";
import type { FindPartName, FindTarget } from "./find-folds";
import { messageFindParts, type FindPart } from "./find-message-text";
import { findPartKey, type FindSource } from "./find-text";

/** The words of one part of one row. Several matches share it. */
export interface FindRow extends FindTarget {
  /** Names this part for as long as the bar is open. */
  id: string;
  turnKey: string;
  source: FindSource;
}

export const findRowId = (key: string, part: FindPartName): string => `${part}:${key}`;

export interface FindTranscript {
  turns: readonly Turn[];
  subagentChildren: ReadonlyMap<string, readonly AgentMessage[]>;
  editBaselines: ReadonlyMap<string, string>;
  /** The provider turn is still running, so its trailing prose is not settled. */
  live: boolean;
  /** Newer words of a message that streams outside React. */
  readLive?: (message: AgentMessage) => AgentMessage;
  /** The new agent chat: how it shows the steps of a turn. */
  steps?: FindSteps;
}

/** Reads transcripts for one open bar. A message keeps its words until it
 * changes, so a growing chat only reads what is new. */
export function createFindReader() {
  const parts = new WeakMap<AgentMessage, { baseline: string | undefined; parts: FindPart[] }>();
  const read = (message: AgentMessage, baseline: string | undefined): FindPart[] => {
    const known = parts.get(message);
    if (known && known.baseline === baseline) return known.parts;
    const next = messageFindParts(message, baseline);
    parts.set(message, { baseline, parts: next });
    return next;
  };

  return {
    /** Whether a page of older messages has a match in a row the chat would show. */
    holds(page: readonly AgentMessage[], query: FindQuery, steps?: FindSteps): boolean {
      const tools = new Set(page.flatMap((message) => message.kind === "tool" ? [message.toolCallId] : []));
      const subagentChildren = new Map<string, AgentMessage[]>();
      const own = page.filter((message) => {
        const parent = transcriptParentId(message);
        if (!parent || !tools.has(parent)) return (message.kind as string) !== "mode_switch";
        subagentChildren.set(parent, subagentChildren.get(parent) ?? []);
        subagentChildren.get(parent)!.push(message);
        return false;
      });
      return this.rows({ turns: groupMessagesIntoTurns(own), subagentChildren, editBaselines: new Map(), live: false, steps })
        .some(({ source }) => source.count(query) > 0);
    },

    rows({ turns, subagentChildren, editBaselines, live, readLive, steps }: FindTranscript): FindRow[] {
      const rows: FindRow[] = [];
      const add = (turn: string, path: string[], part: FindPart) => {
        const row = (name: FindPartName, source: FindSource) => rows.push({ id: findRowId(part.key, name), key: part.key, part: name, path, turnKey: turn, source });
        row("head", part.head);
        if (part.body) row("body", part.body);
      };
      const visit = (turn: string, within: readonly string[], source: AgentMessage) => {
        const message = readLive?.(source) ?? source;
        const path = [...within, message.id];
        const own = read(message, message.kind === "tool" ? editBaselines.get(message.toolCallId) : undefined);
        const subagent = message.kind === "tool" && (resolveRenderer(message).Component as unknown) === SubagentCard;
        if (!subagent) return own.forEach((part) => add(turn, path, part));
        const children = subagentChildren.get((message as AgentToolMessage).toolCallId) ?? [];
        const report = findPartKey(message.id, "result");
        for (const part of own) if (part.key !== report) add(turn, path, part);
        visitAll(turn, path, [...children], {});
        const result = own.find(({ key }) => key === report);
        if (result && !reportInChildren(agentReportText(message as AgentToolMessage), children)) add(turn, path, result);
      };
      const visitAll = (turn: string, within: readonly string[], events: AgentMessage[], options: Parameters<typeof shown>[1]) => {
        if (!steps) return shown(events, options).forEach((event) => visit(turn, within, event));
        for (const row of steps(readLive ? events.map(readLive) : events, { ...options, baselines: editBaselines }))
          if ("part" in row) add(turn, [...within, ...row.path], row.part);
          else visit(turn, within, row);
      };
      turns.forEach((turn, index) => {
        const key = turnKey(turn);
        if (turn.userPrompt) visit(key, [], turn.userPrompt);
        visitAll(key, [], turn.events, {
          inBetweenOutside: !!steps,
          live: live && index === turns.length - 1,
          failureTurnId: turn.recordedTurnId ?? undefined,
          usageEvents: turn.providerEvents,
        });
      });
      return rows;
    },
  };
}

const shown = (events: AgentMessage[], options: Parameters<typeof partitionTurnSequence>[1]): AgentMessage[] =>
  workingFeedEvents(partitionTurnSequence(events, options).flatMap((segment) => segment.events));
