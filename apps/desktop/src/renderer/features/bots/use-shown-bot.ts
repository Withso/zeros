// The Bot the Bots page shows, for the shell's tab: the same list, selection
// and rule as the page, so the tab and the page always name the same Bot.

import type { BotSummary } from "../../platform/cloud-bots";
import { shownBot } from "./bots-model";
import { scopeKey, useBotsList, useBotsScope } from "./bots-data";
import { useBotsNav } from "./bots-nav";

/** Null in All Bots, where Bots do not exist, and while `enabled` is false. */
export function useShownBot(enabled: boolean): BotSummary | null {
  const scope = useBotsScope();
  const asked = enabled ? scope : null;
  const list = useBotsList(asked);
  const nav = useBotsNav(asked ? scopeKey(asked) : null);
  return asked ? shownBot(list.data, nav) : null;
}
