import type { DesignToolInput } from "@zeros/design-runtime/agent-tools";
import { changeDesign } from "./agent-change";
import { checkDesign } from "./agent-check";
import { lookAtDesign } from "./agent-look";
import { DesignAgentMemory } from "./agent-memory";
import { pictureOfDesign } from "./agent-picture";
import type { DesignAgentConversation } from "./agent-save";
import { designAgentPlace, type DesignAgentPlace } from "./agent-target";
import type { DesignDirectoryRename } from "./workspace-history";

/** Text that all conversations hold on to together. */
const KEPT_CHARS = 64 * 1024 * 1024;
const KEPT_CONVERSATIONS = 64;

/** What the tools need from the engine that they run in. */
export interface DesignAgentServiceHost extends Pick<DesignAgentConversation, "record" | "changed"> {
  /** The checkouts that this agent may reach. */
  checkouts(caller: DesignAgentCaller): readonly { id: string; path: string; repoRoot: string }[];
  /** Starts the browser where nothing else did. */
  prepareBrowser?(): Promise<unknown> | undefined;
}

/** An agent that calls a tool. */
export interface DesignAgentCaller {
  /** What it saw and changed is remembered for this conversation. */
  conversation: string;
  workingFolder: string;
  /** The workspace that the conversation belongs to, where one engine has several. */
  workspaceId?: string;
}

/** The design tools for the agents of one engine, Local or Cloud. */
export class DesignAgentService {
  private readonly memories = new Map<string, DesignAgentMemory>();

  constructor(private readonly host: DesignAgentServiceHost, private readonly keptChars = KEPT_CHARS) {}

  async look(input: DesignToolInput<"design_look">, caller: DesignAgentCaller, signal?: AbortSignal): ReturnType<typeof lookAtDesign> {
    return lookAtDesign(input, await this.place(caller), signal);
  }

  async picture(input: DesignToolInput<"design_picture">, caller: DesignAgentCaller, signal?: AbortSignal): ReturnType<typeof pictureOfDesign> {
    return pictureOfDesign(input, await this.place(caller), signal);
  }

  async check(input: DesignToolInput<"design_check">, caller: DesignAgentCaller, signal?: AbortSignal): ReturnType<typeof checkDesign> {
    return checkDesign(input, await this.place(caller), signal);
  }

  async change(input: DesignToolInput<"design_change">, caller: DesignAgentCaller & Pick<DesignAgentConversation, "turn" | "assertCurrent">, signal?: AbortSignal): ReturnType<typeof changeDesign> {
    return changeDesign(input, await this.place(caller), {
      turn: caller.turn,
      assertCurrent: () => caller.assertCurrent(),
      record: (root, entry) => this.host.record(root, entry),
      changed: root => this.host.changed?.(root),
    }, signal);
  }

  /** The conversations go on in a Design folder that got another name. */
  renamed(root: string, { from, to }: Pick<DesignDirectoryRename, "from" | "to">): void {
    for (const memory of this.memories.values()) memory.renamed(root, from, to);
  }

  private async place(caller: DesignAgentCaller): Promise<DesignAgentPlace> {
    // Each tool says itself what it could not do without a browser.
    await this.host.prepareBrowser?.()?.catch(() => {});
    return designAgentPlace(caller.workingFolder, this.host.checkouts(caller), this.memory(caller.conversation));
  }

  /** One that is forgotten has to look again before it changes something. */
  private memory(conversation: string): DesignAgentMemory {
    const memory = this.memories.get(conversation) ?? new DesignAgentMemory();
    this.memories.delete(conversation);
    this.memories.set(conversation, memory);
    let chars = 0;
    for (const [index, [id, { size }]] of [...this.memories].reverse().entries()) {
      chars += size;
      if (index && (index >= KEPT_CONVERSATIONS || chars > this.keptChars)) this.memories.delete(id);
    }
    return memory;
  }
}
