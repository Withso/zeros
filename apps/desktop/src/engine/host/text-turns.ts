import type { RemoteStopReason } from "@zeros/protocol/remote-agents";
import { HOST_REPLY_TOO_LARGE_TEXT, hostTurnNotice } from "../../../shared/remote-turn-notice";
import type { HostAgentEvent, HostEnginePort } from "./adapter";
import { TRANSCRIPT_ENTRY_MAX_BYTES } from "./operation-params";

type Request = Parameters<HostEnginePort["startTurn"]>[0];
export interface CommandResult { exitCode: number; output: string }
export type WorkspaceCommand = (command: string, signal: AbortSignal, current: () => boolean) => Promise<CommandResult>;
type TextRequest = Pick<Request, "chatId" | "turnId" | "prompt" | "dispatch" | "authorize" | "scope" | "mayRunCommand"> & {
  command?: WorkspaceCommand;
};
/** Who may answer a one-turn text chat: a Cloud-saved Claude, Codex or Cursor login, or a host's Cursor or Antigravity check. */
export const HOST_TEXT_PROVIDERS = ["claude", "codex", "cursor", "antigravity"] as const;
export type HostTextProvider = typeof HOST_TEXT_PROVIDERS[number];
export type GenerateText = (input: { prompt: string; signal: AbortSignal; runCommand?: (command: string) => Promise<CommandResult> }) => AsyncIterable<string>;

export class ProviderShutdownError extends Error {
  constructor() {
    super("Provider shutdown unconfirmed");
  }
}

export async function finishProvider(stop: () => void | Promise<unknown>, clean: () => void) {
  try { await stop(); }
  catch {
    // Failure to release a provider must keep the profile locked.
    try { clean(); } catch { /* secondary cleanup failure */ }
    throw new ProviderShutdownError();
  }
  clean();
}

interface Running {
  turnId: string;
  abort: AbortController;
  ended: Promise<void>;
}

/** The provider receives no host paths or controller identity. A scoped command tool requires separate opt-in. */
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

  allows(scope: Request["scope"]): boolean {
    return !this.permits || this.permits(scope);
  }

  start(input: TextRequest): boolean {
    const { chatId, turnId, scope } = input;
    const authorize = () => this.allows(scope) && input.authorize();
    if (this.stopped || this.active.has(chatId) || this.active.size >= 4 || !authorize() || input.dispatch?.() === false) return false;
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

  get activeForUpdate(): boolean {
    return this.active.size > 0;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const turns = [...this.active.values()];
    for (const turn of turns) turn.abort.abort();
    await Promise.allSettled(turns.map(turn => turn.ended));
    if (this.shutdownError) throw this.shutdownError;
  }

  private async run({ turnId, prompt, authorize, command, mayRunCommand }: TextRequest, abort: AbortController): Promise<void> {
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
    let stopReason: RemoteStopReason = "cancelled";
    const commandAllowed = () => {
      try { return allowed() && mayRunCommand?.() === true; } catch { return false; }
    };
    let pending: Promise<CommandResult> | undefined;
    let remaining = 12;
    const runCommand = async (script: string) => {
      if (!command || !commandAllowed() || pending || remaining < 1 || typeof script !== "string" || !script.trim() ||
        script.includes("\0") || Buffer.byteLength(script) > 8192) throw new Error("command-unavailable");
      remaining--;
      try {
        pending = command(script, signal, commandAllowed);
        const result = await pending;
        if (!commandAllowed()) throw new Error("command-access-changed");
        return result;
      } finally {
        pending = undefined;
      }
    };
    try {
      const tools = command && commandAllowed() ? { runCommand } : {};
      for await (const text of this.generate({ prompt, signal, turnId, ...tools })) {
        if (!allowed()) break;
        if (!text) continue;
        bytes += Buffer.byteLength(text);
        if (bytes > TRANSCRIPT_ENTRY_MAX_BYTES || ++count > 512) {
          stopReason = "failed";
          publish(hostTurnNotice(turnId, HOST_REPLY_TOO_LARGE_TEXT));
          return;
        }
        publish({ kind: "text", turnId, text });
        if (signal.aborted) break;
      }
      if (!bytes) throw new Error("Empty reply");
      if (allowed()) stopReason = "end_turn";
    } catch (error) {
      // A failed stop must still block profile release after the turn leaves the active map.
      if (error instanceof ProviderShutdownError) {
        this.stopped = true;
        this.shutdownError = error;
      }
      if (stopReason !== "failed" && allowed()) publish({ kind: "text", turnId, text: "The agent could not complete this request." });
    } finally {
      clearInterval(monitor);
      clearTimeout(deadline);
      abort.abort();
      if (pending) await Promise.allSettled([pending]);
      publish({ kind: "done", turnId, stopReason });
    }
  }
}
