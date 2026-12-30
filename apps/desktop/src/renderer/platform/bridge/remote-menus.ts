import { z } from "zod";
import { RemoteAgentChoiceSchema, RemoteAgentsListResultSchema, type RemoteAgentsList } from "@zeros/protocol/remote-agents";
import type { RemoteChatChoice } from "./remote-chat-queues";

export const REMOTE_MENUS_KEY = "zeros:remote-menus:v1";
const MAX_PAIRINGS = 16, MAX_CHATS = 200;
/** `settings`: saved by an app that keeps a model's efforts only from a computer that takes one. */
const Saved = z.record(z.string(), z.object({ settings: z.literal(true).optional(), files: z.boolean().optional(), pages: z.boolean().optional(), agents: RemoteAgentsListResultSchema.optional(), choices: z.array(z.tuple([z.string(), RemoteAgentChoiceSchema])) }));
interface Menus { files?: boolean; pages?: boolean; agents?: RemoteAgentsList; choices: Map<string, RemoteChatChoice> }

/**
 * What each computer last answered the menus of a message box with, so that a
 * chat has them from its first moment and not only once its computer is
 * connected. Names of agents, models and modes, never an account, a path or
 * anything somebody wrote. By pairing: the same computer under another account,
 * or added anew, starts without them.
 */
export class RemoteMenus {
  private readonly pairings = new Map<string, Menus>();

  constructor(private readonly storage?: Pick<Storage, "getItem" | "setItem">) {
    try {
      const saved = Saved.safeParse(JSON.parse(storage?.getItem(REMOTE_MENUS_KEY) ?? "null"));
      if (saved.success) for (const [pairing, { settings, files, pages, agents, choices }] of Object.entries(saved.data)) this.pairings.set(pairing, { files, pages, ...(agents && { agents: settings ? agents : withoutSettings(agents) }), choices: new Map(choices) });
    } catch { /* The computers answer again. */ }
  }

  agents(pairing: string): RemoteAgentsList | undefined { return this.pairings.get(pairing)?.agents; }
  /** Whether it takes files with a message. */
  files(pairing: string): boolean { return !!this.pairings.get(pairing)?.files; }
  /** Whether pages that run there open here. */
  pages(pairing: string): boolean { return !!this.pairings.get(pairing)?.pages; }
  choice(pairing: string, chatKey: string): RemoteChatChoice | undefined { return this.pairings.get(pairing)?.choices.get(chatKey); }

  keepAgents(pairing: string, agents: RemoteAgentsList): void {
    if (same(this.agents(pairing), agents)) return;
    this.used(pairing).agents = agents;
    this.save();
  }

  keepFiles(pairing: string, files: boolean): void {
    if (files === this.files(pairing)) return;
    this.used(pairing).files = files;
    this.save();
  }

  /** True: that is new. */
  keepPages(pairing: string, pages: boolean): boolean {
    if (pages === this.pages(pairing)) return false;
    this.used(pairing).pages = pages;
    this.save();
    return true;
  }

  /** Undefined: there is nothing to choose in that chat. */
  keepChoice(pairing: string, chatKey: string, choice: RemoteChatChoice | undefined): void {
    if (same(this.choice(pairing, chatKey), choice)) return;
    const { choices } = this.used(pairing);
    choices.delete(chatKey);
    if (choice) choices.set(chatKey, choice);
    for (const old of [...choices.keys()].slice(0, -MAX_CHATS)) choices.delete(old);
    this.save();
  }

  /** The pairings there are. Of any other nothing stays. */
  retain(pairings: readonly string[]): void {
    const gone = [...this.pairings.keys()].filter(pairing => !pairings.includes(pairing));
    for (const pairing of gone) this.pairings.delete(pairing);
    if (gone.length) this.save();
  }

  private used(pairing: string): Menus {
    const menus = this.pairings.get(pairing) ?? { choices: new Map() };
    this.pairings.delete(pairing);
    this.pairings.set(pairing, menus);
    for (const old of [...this.pairings.keys()].slice(0, -MAX_PAIRINGS)) this.pairings.delete(old);
    return menus;
  }

  private save(): void {
    try { this.storage?.setItem(REMOTE_MENUS_KEY, JSON.stringify(Object.fromEntries([...this.pairings].map(([pairing, { files, pages, agents, choices }]) => [pairing, { settings: true, files, pages, agents, choices: [...choices] }])))); }
    catch { /* They are still in this window. */ }
  }
}

/** The models by name alone: an earlier computer names efforts too, but takes none. */
export const withoutSettings = (list: RemoteAgentsList): RemoteAgentsList => ({
  ...list, agents: list.agents.map(agent => ({ ...agent, ...(agent.models && { models: agent.models.map(({ id, name }) => ({ id, name })) }) })),
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
