import type { AgentMessage } from "@zeros/protocol/agent-messages";
import { RemoteRewindResultSchema, type RemoteRewindRequest } from "@zeros/protocol/remote-rewinds";
import { RemotePromptResultSchema } from "@zeros/protocol/remote-authority";
import { panelFailure, RemoteRefusedError } from "./remote-unavailable";

/** One chat on another computer, as this window shows it. */
export interface RemoteChatToRewind {
  /** What the ids of its messages begin with. */
  prefix: string;
  shown: readonly AgentMessage[];
  running(): boolean;
  stop(): Promise<void>;
  /** Rejects with a `RemoteRefusedError` that names the host's reason. */
  send(operation: "chats.rewind" | "AGENT_PROMPT", at: RemoteRewindRequest): Promise<unknown>;
}

/** Whose messages a person may take back in a workspace there: their own, or everybody's where it is theirs. */
export interface RewindRights { accountId: string; deviceId: string; owner: boolean }

/** An agent that doesn't stop by itself is ended after ten seconds. */
const ENDS_MS = 15_000;
const LOOK_MS = 150;

const numberOf = (prefix: string, id: string) => {
  const seq = id.startsWith(prefix) ? id.slice(prefix.length) : "";
  return /^[1-9]\d{0,14}$/.test(seq) ? Number(seq) : null;
};

/** Where to go on from, and the newest message that this window shows. Null: no message of this chat as it stands. */
export function rewindRequest(prefix: string, shown: readonly AgentMessage[], messageId: string): RemoteRewindRequest | null {
  const from = numberOf(prefix, messageId), last = shown.filter(message => message.kind === "text" && message.role === "user").at(-1);
  const lastPrompt = last && numberOf(prefix, last.id);
  return from && lastPrompt && lastPrompt >= from ? { from, lastPrompt } : null;
}

/** Goes on from this message. With `edit`, another one is sent in its place. The number undoes it, where nothing was sent. */
export async function rewindRemoteChat(chat: RemoteChatToRewind, messageId: string, edit = false,
  wait: (ms: number) => Promise<unknown> = ms => new Promise(resolve => setTimeout(resolve, ms))): Promise<string | null> {
  const at = rewindRequest(chat.prefix, chat.shown, messageId);
  if (!at) throw new Error(MOVED);
  let stopped = false;
  for (let waited = 0; waited <= ENDS_MS; waited += LOOK_MS) {
    if (chat.running() && !stopped) {
      stopped = true;
      await chat.stop();
    }
    if (chat.running()) { await wait(LOOK_MS); continue; }
    const answer = await chat.send(edit ? "AGENT_PROMPT" : "chats.rewind", at).catch((error: unknown) => {
      if (error instanceof RemoteRefusedError) throw error.reason === "turn-not-owned" ? new Error(OTHERS) : panelFailure(error.reason);
      throw error;
    });
    const result = edit ? RemotePromptResultSchema.safeParse(answer) : RemoteRewindResultSchema.safeParse(answer);
    if (!result.success) throw panelFailure("invalid-response");
    if (result.data.state === "gone") throw new Error(MOVED);
    if (result.data.state !== "working") return result.data.state === "rewound" ? result.data.rewindId : null;
    // Its end is on the way here, or somebody else's message began a turn.
    stopped = false;
    await wait(LOOK_MS);
  }
  throw new Error(WORKING);
}

const MOVED = "Something was written in this chat meanwhile. Look at it first.";
const WORKING = "The agent is still working. Stop it, then try again.";
const OTHERS = "Only the workspace’s owner can take back what others wrote.";
