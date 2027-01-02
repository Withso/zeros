// The rows of a chat as its data says them and as its page shows them, for the
// tests of find in chat. Both have to hold each word as often.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { expect } from "vitest";

import { parseFindQuery } from "@/renderer/shared/lib/find-query";
import { TooltipProvider } from "@/renderer/shared/ui/primitives/tooltip";
import type { RendererContext } from "../renderers/types";
import { groupMessagesIntoTurns } from "../turn-grouping";
import { TurnDisclosureProvider } from "../turn-disclosures";
import type { AgentMessage } from "../use-agent-session";
import { createFindFolds, FindFoldsContext } from "../find/find-folds";
import { createFindReader } from "../find/find-rows";
import { collectRowText, FIND_BREAK, FIND_ROW, findMatches } from "../find/find-text";
import { NextChat } from "../next/next-chat";
import { StepsKnownContext, stepsKnown } from "../next/chat/steps/step-known";
import type { FindSteps } from "../next/chat/steps/step-find";

/** Each row of the page and of the data, with how often it holds each word. */
export async function readBoth(events: AgentMessage[], children = new Map<string, AgentMessage[]>(), steps?: FindSteps) {
  const { EventStripe } = await import("../renderers/event-stripe");
  const container = document.createElement("div");
  document.body.append(container);
  const folds = createFindFolds();
  const turns = groupMessagesIntoTurns(events);
  const rows = createFindReader().rows({ turns, subagentChildren: children, editBaselines: new Map(), live: false, steps });
  const ctx = {
    attachmentImagesActive: false, pendingQuestionToolCallIds: new Set(), editBaselines: new Map(), subagentChildren: children,
  } as unknown as RendererContext;
  const root: Root = createRoot(container);
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  await act(async () => root.render(createElement(NextChat.Provider, { value: !!steps }, createElement(StepsKnownContext.Provider, { value: stepsKnown(turns) }, createElement(TooltipProvider, null,
    createElement(FindFoldsContext.Provider, { value: folds },
      createElement(TurnDisclosureProvider, { events, subagentChildren: children,
        children: createElement(EventStripe, { events, ctx, live: false, groupKey: "turn" }) })))))));
  const seen: { key: string; part: string; page: string; words: Record<string, [data: number, page: number]> }[] = [];
  for (const row of rows) {
    for (let round = 0; round < 5; round++) {
      let opened = false;
      await act(async () => { opened = folds.reveal(row); });
      await settle();
      if (!opened) break;
    }
    const element = [...container.querySelectorAll(`[${FIND_ROW}]`)].find((candidate) => candidate.getAttribute(FIND_ROW) === row.key);
    const found = element && collectRowText(element, row.part);
    const page = found ? found.text.split(FIND_BREAK).map((block) => block.trim()).filter(Boolean).join(" | ") : "";
    const words = [...new Set(["cookie", ...page.match(/[\p{L}\p{N}]+/gu) ?? []])];
    seen.push({ key: row.key, part: row.part, page, words: Object.fromEntries(words.map((word) => {
      const query = parseFindQuery(word)!;
      return [word, [row.source.count(query), found ? findMatches(found, query).length : 0]];
    })) });
  }
  const drawn = [...container.querySelectorAll(`[${FIND_ROW}]`)].map((element) => element.getAttribute(FIND_ROW)!);
  act(() => root.unmount());
  container.remove();
  return { seen, drawn, known: new Set(rows.map(({ key }) => key)) };
}

export async function expectSame(events: AgentMessage[], page: string[], children?: Map<string, AgentMessage[]>, steps?: FindSteps) {
  const { seen, drawn, known } = await readBoth(events, children, steps);
  expect(seen.map((row) => row.page).filter(Boolean)).toEqual(page);
  for (const { key, part, words } of seen)
    for (const [word, [data, shown]] of Object.entries(words)) expect(`${key} ${part} ${word} ${data}`).toBe(`${key} ${part} ${word} ${shown}`);
  for (const key of drawn) expect(known, key).toContain(key);
}
