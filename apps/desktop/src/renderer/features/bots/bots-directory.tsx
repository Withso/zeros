// All Bots: the owner's Bots in this organization, private to them. Personal
// lists active and paused Bots; Archived lists archived ones, each with
// Unarchive. Search filters the current tab; a tile opens that Bot.

import { useRef, type KeyboardEvent } from "react";
import { Plus, Search } from "lucide-react";

import type { BotSummary } from "../../platform/cloud-bots";
import { Button } from "../../shared/ui/primitives/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../../shared/ui/primitives/input-group";
import { Tabs, TabsList, TabsTrigger } from "../../shared/ui/primitives/tabs";
import { BotAvatar } from "./avatar";
import { directoryBots, lastActiveLabel, type BotsTab } from "./bots-model";
import { BotsEmpty } from "./bots-empty";

export interface BotsDirectoryProps {
  bots: readonly BotSummary[];
  tab: BotsTab;
  query: string;
  /** Bots whose Unarchive is in flight. */
  unarchiving: ReadonlySet<string>;
  onTab: (tab: BotsTab) => void;
  onQuery: (query: string) => void;
  onOpen: (id: string) => void;
  onUnarchive: (bot: BotSummary) => void;
  onNew: () => void;
  onClose: () => void;
}

export function BotsDirectory(props: BotsDirectoryProps) {
  const { bots, tab, query } = props;
  const gridRef = useRef<HTMLDivElement>(null);
  const shown = directoryBots(bots, tab, query);
  const personal = bots.filter((bot) => bot.lifecycle !== "archived").length;
  const archived = bots.length - personal;

  // Arrow keys walk the tiles by row and column; Escape returns to the open Bot.
  const onGridKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement;
    const tiles = [...(gridRef.current?.querySelectorAll<HTMLElement>("[data-bot-tile-open]") ?? [])];
    const index = tiles.indexOf(target);
    if (index < 0) return;
    const top = tiles[0]?.getBoundingClientRect().top ?? 0;
    const columns = Math.max(1, tiles.filter((tile) => tile.getBoundingClientRect().top === top).length);
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns }[event.key];
    if (step === undefined) return;
    event.preventDefault();
    tiles[Math.min(tiles.length - 1, Math.max(0, index + step))]?.focus();
  };

  return (
    <section
      aria-label="All Bots"
      data-bots-all={tab}
      className="bg-bg1 flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        if (event.target instanceof HTMLInputElement && query) {
          event.preventDefault();
          props.onQuery("");
          return;
        }
        event.preventDefault();
        props.onClose();
      }}
    >
      <div className="mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-5 px-8 pt-10 pb-10">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-fg1 m-0 text-lg leading-7 font-semibold">Bots</h1>
          <Button type="button" variant="primary" onClick={props.onNew} data-bots-new="">
            <Plus strokeWidth={1.5} />
            New Bot
          </Button>
        </div>
        <Tabs value={tab} onValueChange={(value) => props.onTab(value as BotsTab)}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <TabsList variant="chrome" aria-label="Bots" className="p-0">
              <TabsTrigger variant="chrome" value="personal" data-all-tab="personal">
                Personal <span className="text-fg3 font-normal tabular-nums">{personal}</span>
              </TabsTrigger>
              <TabsTrigger variant="chrome" value="archived" data-all-tab="archived">
                Archived <span className="text-fg3 font-normal tabular-nums">{archived}</span>
              </TabsTrigger>
            </TabsList>
            <InputGroup className="w-56">
              <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
              <InputGroupInput
                type="search"
                aria-label="Search Bots"
                placeholder="Search Bots"
                value={query}
                onChange={(event) => props.onQuery(event.target.value)}
                spellCheck={false}
                autoComplete="off"
                data-bots-search=""
              />
            </InputGroup>
          </div>
        </Tabs>
        <div role="tabpanel" aria-label={tab === "archived" ? "Archived Bots" : "Personal Bots"} className="@container/bots">
          {shown.length > 0 ? (
            <div
              ref={gridRef}
              role="list"
              onKeyDown={onGridKey}
              className="grid grid-cols-2 gap-3 @md/bots:grid-cols-3 @xl/bots:grid-cols-4 @3xl/bots:grid-cols-5 @4xl/bots:grid-cols-6"
            >
              {shown.map((bot) => (
                <BotTile
                  key={bot.id}
                  bot={bot}
                  unarchiving={props.unarchiving.has(bot.id)}
                  onOpen={props.onOpen}
                  onUnarchive={props.onUnarchive}
                />
              ))}
            </div>
          ) : query.trim() ? (
            <div className="flex flex-col items-center gap-2 py-12" data-all-empty="">
              <p className="text-fg2 m-0 text-xs leading-4.5">No Bots match “{query.trim()}”</p>
              <Button type="button" variant="ghost" size="compact" onClick={() => props.onQuery("")}>Clear search</Button>
            </div>
          ) : tab === "archived" ? (
            <p className="text-fg3 m-0 py-12 text-center text-xs leading-4.5" data-all-empty="">No archived Bots</p>
          ) : (
            <BotsEmpty onNew={props.onNew} />
          )}
        </div>
      </div>
    </section>
  );
}

function BotTile({ bot, unarchiving, onOpen, onUnarchive }: {
  bot: BotSummary;
  unarchiving: boolean;
  onOpen: (id: string) => void;
  onUnarchive: (bot: BotSummary) => void;
}) {
  const archived = bot.lifecycle === "archived";
  return (
    <div
      role="listitem"
      data-bot-tile={bot.id}
      className="border-border1 bg-bg1-raised hover:bg-bg1-raised-hover has-[>button:focus-visible]:inset-ring has-[>button:focus-visible]:inset-ring-accent relative flex h-48 min-w-0 flex-col items-center justify-center gap-1 rounded-xl border px-3"
    >
      <Button
        type="button"
        variant="ghost"
        aria-label={`Open ${bot.name}`}
        onClick={() => onOpen(bot.id)}
        className="absolute inset-0 size-full rounded-xl border-0 p-0 shadow-none hover:bg-transparent focus-visible:outline-none"
        data-bot-tile-open=""
      />
      <span className="pointer-events-none relative mb-1 inline-flex">
        <BotAvatar avatar={bot.avatar} size={100} motion="still" />
      </span>
      <span className="text-fg1 pointer-events-none relative w-full truncate text-center text-xs leading-4.5 font-medium">{bot.name}</span>
      {archived ? (
        <Button
          type="button"
          variant="secondary"
          size="compact"
          className="relative mt-1 rounded-full"
          aria-label={`Unarchive ${bot.name}`}
          loading={unarchiving}
          onClick={() => onUnarchive(bot)}
          data-bot-unarchive=""
        >
          Unarchive
        </Button>
      ) : (
        <span className="text-fg3 pointer-events-none relative text-3xxs leading-4">{lastActiveLabel(bot)}</span>
      )}
    </div>
  );
}
