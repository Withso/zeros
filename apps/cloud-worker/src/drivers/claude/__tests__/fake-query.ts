import type { Options, PermissionMode, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

export class Channel<T> implements AsyncIterable<T> {
  private values: T[] = [];
  private waiting?: { resolve: (item: IteratorResult<T>) => void; reject: (error: Error) => void };
  private ended = false;
  private failure?: Error;
  push(value: T): void { if (this.waiting) { const { resolve } = this.waiting; this.waiting = undefined; resolve({ done: false, value }); } else this.values.push(value); }
  end(): void { this.ended = true; this.waiting?.resolve({ done: true, value: undefined }); this.waiting = undefined; }
  /** End the stream as the SDK does when the CLI exits nonzero. */
  fail(error: Error): void { this.failure = error; this.waiting?.reject(error); this.waiting = undefined; }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.values.length ? Promise.resolve({ done: false, value: this.values.shift()! })
      : this.failure ? Promise.reject(this.failure)
      : this.ended ? Promise.resolve({ done: true, value: undefined }) : new Promise((resolve, reject) => { this.waiting = { resolve, reject }; }) };
  }
}

export class FakeQuery extends Channel<unknown> {
  closed = false; interrupts = 0; models: string[] = [];
  flagSettings: Record<string, unknown>[] = [];
  modes: string[] = [];
  async setPermissionMode(mode: string): Promise<{ mode?: PermissionMode } | undefined> { this.modes.push(mode); return { mode: mode as PermissionMode }; }
  private readonly input: AsyncIterator<SDKUserMessage>;
  constructor(readonly args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) { super(); this.input = args.prompt[Symbol.asyncIterator](); }
  async read(): Promise<SDKUserMessage> { const next = await this.input.next(); if (next.done) throw new Error("Input ended"); return next.value; }
  async interrupt(): Promise<void> { this.interrupts++; }
  stoppedTasks: string[] = [];
  async stopTask(taskId: string): Promise<void> { this.stoppedTasks.push(taskId); }
  async setModel(model: string): Promise<void> { this.models.push(model); }
  async applyFlagSettings(settings: Record<string, unknown>): Promise<void> { this.flagSettings.push(settings); }
  close(): void { this.closed = true; this.end(); }
}

export function harness() {
  const queries: FakeQuery[] = [];
  return { queries, query: (args: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => { const query = new FakeQuery(args); queries.push(query); return query; } };
}

export const nativeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const input = { sessionId: "execution", nativeSessionId: nativeId, cwd: "/fixture/checkout", model: "claude-sonnet-4-6", oauthToken: "offline-oauth-placeholder" };
export const text = (text: string) => [{ type: "text" as const, text }];
export const result = (uuid?: string, fields: Record<string, unknown> = {}) => ({ type: "result", subtype: "success", result: "", session_id: nativeId, ...(uuid ? { user_message_uuid: uuid } : {}), ...fields });
export const tick = () => new Promise<void>(resolve => setImmediate(resolve));
