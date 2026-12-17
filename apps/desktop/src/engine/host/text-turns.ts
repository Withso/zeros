import type { HostAgentEvent, HostEnginePort } from "./adapter";
import { TRANSCRIPT_ENTRY_MAX_BYTES } from "./operation-params";

type Request = Parameters<HostEnginePort["startTurn"]>[0];
type TextRequest = Pick<Request, "chatId" | "turnId" | "prompt" | "authorize" | "scope">;
export const HOST_TEXT_PROVIDERS = ["claude", "codex", "cursor", "opencode", "antigravity"] as const;
export type HostTextProvider = typeof HOST_TEXT_PROVIDERS[number];
export type GenerateText = (input: { prompt: string; signal: AbortSignal }) => AsyncIterable<string>;

export class ProviderShutdownError extends Error {
  constructor() {
    super("Provider shutdown unconfirmed");
  }
}

interface Running {
  turnId: string;
  abort: AbortController;
  ended: Promise<void>;
}

/** A host-selected, tool-free provider. It receives no checkout, provider settings or controller identity. */
export class HostTextTurns {
  private readonly active = new Map<string, Running>();
  private stopped = false;
  private shutdownError?: ProviderShutdownError;

  constructor(
    readonly agentId: HostTextProvider,
    private readonly generate: (input: Parameters<GenerateText>[0] & { turnId: string }) => AsyncIterable<string>,
    private readonly emit: (event: HostAgentEvent) => void,
    private readonly permits?: (scope: Request["scope"]) => boolean,
  ) {}

  start(input: TextRequest): boolean {
    const { chatId, turnId, scope } = input;
    const authorize = () => (!this.permits || this.permits(scope)) && input.authorize();
    if (this.stopped || this.active.has(chatId) || this.active.size >= 4 || !authorize()) return false;
    const abort = new AbortController();
    const ended = this.run({ ...input, authorize }, abort).finally(() => this.active.delete(chatId));
    this.active.set(chatId, { turnId, abort, ended });
    return true;
  }

  cancel(chatId: string, turnId: string): boolean {
    const current = this.active.get(chatId);
    if (!current || current.turnId !== turnId || current.abort.signal.aborted) return false;
    current.abort.abort();
    return true;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const turns = [...this.active.values()];
    for (const turn of turns) turn.abort.abort();
    await Promise.allSettled(turns.map(turn => turn.ended));
    if (this.shutdownError) throw this.shutdownError;
  }

  private async run({ turnId, prompt, authorize }: TextRequest, abort: AbortController): Promise<void> {
    const { signal } = abort;
    const allowed = () => {
      if (signal.aborted) return false;
      try {
        if (authorize()) return true;
      } catch {
        // Loss of the grant store ends an active turn just like loss of the grant.
      }
      abort.abort();
      return false;
    };
    const publish = (event: HostAgentEvent) => {
      try {
        this.emit(event);
      } catch {
        // Delivery may already have appended the entry. Stop the producer without retrying it.
        abort.abort();
      }
    };
    const monitor = setInterval(allowed, 1_000);
    const deadline = setTimeout(() => abort.abort(), 90_000);
    let bytes = 0;
    let count = 0;
    let complete = false;
    try {
      for await (const text of this.generate({ prompt, signal, turnId })) {
        if (!allowed()) break;
        if (!text) continue;
        bytes += Buffer.byteLength(text);
        if (bytes > TRANSCRIPT_ENTRY_MAX_BYTES || ++count > 512) throw new Error("Reply too large");
        publish({ kind: "text", turnId, text });
        if (signal.aborted) break;
      }
      if (!bytes) throw new Error("Empty reply");
      complete = allowed();
    } catch (error) {
      // A failed stop must still block profile release after the turn leaves the active map.
      if (error instanceof ProviderShutdownError) {
        this.stopped = true;
        this.shutdownError = error;
      }
      if (allowed()) publish({ kind: "text", turnId, text: "The agent could not complete this request." });
    } finally {
      clearInterval(monitor);
      clearTimeout(deadline);
      abort.abort();
      publish({ kind: "done", turnId, stopReason: complete ? "end_turn" : "cancelled" });
    }
  }
}
