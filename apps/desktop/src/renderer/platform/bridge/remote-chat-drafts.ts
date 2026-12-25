import { z } from "zod";
import { RemoteRefusedError } from "./remote-unavailable";

/** An empty text removes it. */
export type RemoteDraftAction = { do: "draft" } | { do: "keep-draft"; text: string };

const DraftSchema = z.object({ text: z.string().nullable() });
const SAVE_DELAY_MS = 500, FIRST_RETRY_MS = 500, LAST_RETRY_MS = 60_000;

/**
 * What is written in each chat's message box and not sent. This window has it at once, and main keeps it sealed for the
 * next start of the app: it never stands in the window's own settings.
 */
export class RemoteChatDrafts {
  private readonly texts = new Map<string, string>();
  private readonly loads = new Map<string, Promise<void>>();
  /** What an earlier start left of these is in `texts`, so writing over it loses nothing. */
  private readonly loaded = new Set<string>();
  private readonly unsaved = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saving = Promise.resolve();

  constructor(private readonly ask: (chatKey: string, action: RemoteDraftAction) => Promise<unknown>) {}

  get(chatKey: string): string | undefined { return this.texts.get(chatKey); }

  set(chatKey: string, text: string): void {
    if (text === (this.texts.get(chatKey) ?? "")) return;
    if (text) this.texts.set(chatKey, text);
    else this.texts.delete(chatKey);
    this.unsaved.add(chatKey);
    void this.load(chatKey).catch(() => {});
    this.timer ??= setTimeout(() => void this.save(), SAVE_DELAY_MS);
  }

  /** The chat is gone, and with it what an earlier start left. */
  forget(chatKey: string): void {
    this.texts.delete(chatKey);
    this.loads.set(chatKey, Promise.resolve());
    this.loaded.add(chatKey);
    this.unsaved.add(chatKey);
    void this.save();
  }

  /** Somebody else may sign in next. What was saved comes back for the one who wrote it. */
  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const held of [this.texts, this.loads, this.loaded, this.unsaved]) held.clear();
  }

  /** Resolves once `get` also has what an earlier start left. That stands in front of what was written since. */
  load(chatKey: string): Promise<void> {
    let load = this.loads.get(chatKey);
    if (!load) {
      load = this.earlier(chatKey).then(earlier => {
        if (this.loaded.has(chatKey)) return;
        this.loaded.add(chatKey);
        const written = this.texts.get(chatKey);
        if (earlier) this.texts.set(chatKey, written ? `${earlier}\n\n${written}` : earlier);
        if (this.unsaved.has(chatKey)) this.timer ??= setTimeout(() => void this.save(), SAVE_DELAY_MS);
      });
      // Asked again when the chat is shown again.
      load.catch(() => { this.loads.delete(chatKey); });
      this.loads.set(chatKey, load);
    }
    return load;
  }

  /** Resolves once everything that could be saved is. */
  save(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const saves = [...this.unsaved].filter(chatKey => this.loaded.has(chatKey)).map(async chatKey => {
      this.unsaved.delete(chatKey);
      try { await this.ask(chatKey, { do: "keep-draft", text: this.texts.get(chatKey) ?? "" }); }
      // It is still in this window, and saved with the next letter.
      catch { this.unsaved.add(chatKey); }
    });
    return this.saving = Promise.all([this.saving, ...saves]).then(() => {});
  }

  /** While the app starts, main can't say yet whose it is. */
  private async earlier(chatKey: string): Promise<string> {
    for (let wait = FIRST_RETRY_MS; ; wait *= 2) {
      try {
        const answer = DraftSchema.safeParse(await this.ask(chatKey, { do: "draft" }));
        return answer.success ? answer.data.text ?? "" : "";
      } catch (error) {
        if (wait > LAST_RETRY_MS || error instanceof RemoteRefusedError && error.reason === "storage-locked") throw error;
      }
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}
