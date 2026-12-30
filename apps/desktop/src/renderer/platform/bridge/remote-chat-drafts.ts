import { z } from "zod";
import { ATTACHMENT_LIMITS, draftFiles, MessageFilesSchema, saysSomething, type MessageFile } from "../../../../shared/remote-attachment-contract";
import { RemoteRefusedError } from "./remote-unavailable";

/** Without a text and a file it is removed. */
export type RemoteDraftAction = { do: "draft" } | ({ do: "keep-draft" } & RemoteDraft);
export interface RemoteDraft { text: string; files?: readonly MessageFile[] }

const DraftSchema = z.object({ text: z.string().nullable(), files: MessageFilesSchema.optional() });
const NONE: RemoteDraft = { text: "" };
const draftOf = (text: string, files?: readonly MessageFile[]): RemoteDraft => ({ text, ...(files?.length && { files }) });
const SAVE_DELAY_MS = 500, FIRST_RETRY_MS = 500, LAST_RETRY_MS = 60_000;
/** What is written on is saved only after an earlier draft's files were looked up. Without an answer the box calls them by their own names. */
const LOOK_UP_MS = 5_000;

/**
 * What is written in each chat's message box and not sent. This window has it at once, and main keeps it sealed for the
 * next start of the app: it never stands in the window's own settings.
 */
export class RemoteChatDrafts {
  private readonly drafts = new Map<string, RemoteDraft>();
  private readonly loads = new Map<string, Promise<void>>();
  /** What an earlier start left of these is in `drafts`, so writing over it loses nothing. */
  private readonly loaded = new Set<string>();
  private readonly unsaved = new Set<string>();
  /** What is saved of a draft that has more files than a message can have, until the box says what stays. */
  private readonly saves = new WeakMap<RemoteDraft, RemoteDraft>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private saving = Promise.resolve();

  /** `lookUp`: what the box has to know of an earlier start's files. The draft counts as read only after that, as the box can show it then. */
  constructor(
    private readonly ask: (chatKey: string, action: RemoteDraftAction) => Promise<unknown>,
    private readonly lookUp: (chatKey: string, files: readonly MessageFile[]) => Promise<void> = async () => {},
  ) {}

  get(chatKey: string): RemoteDraft | undefined { return this.drafts.get(chatKey); }

  /** Whether a box holds this file, as far as this window has shown it. `except`: the chat whose own box changes just now. */
  names(attachmentId: string, except?: string): boolean {
    return [...this.drafts].some(([chatKey, { files }]) => chatKey !== except && files?.some(file => file.attachmentId === attachmentId));
  }

  /** `files`: those in the box. One that never got to its computer is asked for again when the box shows it. */
  set(chatKey: string, text: string, files?: readonly MessageFile[]): void {
    const draft = draftOf(text, files);
    if (JSON.stringify(draft) === JSON.stringify(this.get(chatKey) ?? NONE)) return;
    if (saysSomething(text, files)) this.drafts.set(chatKey, draft);
    else this.drafts.delete(chatKey);
    this.unsaved.add(chatKey);
    void this.load(chatKey).catch(() => {});
    this.timer ??= setTimeout(() => void this.save(), SAVE_DELAY_MS);
  }

  /** The chat is gone, and with it what an earlier start left. */
  forget(chatKey: string): void {
    this.drafts.delete(chatKey);
    this.loads.set(chatKey, Promise.resolve());
    this.loaded.add(chatKey);
    this.unsaved.add(chatKey);
    void this.save();
  }

  /** Somebody else may sign in next. What was saved comes back for the one who wrote it. */
  clear(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const held of [this.drafts, this.loads, this.loaded, this.unsaved]) held.clear();
  }

  /** Resolves once `get` also has what an earlier start left. That stands in front of what was written since. */
  load(chatKey: string): Promise<void> {
    let load = this.loads.get(chatKey);
    if (!load) {
      const asked = load = this.earlier(chatKey).then(async earlier => {
        if (earlier?.files) {
          let enough: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([this.lookUp(chatKey, earlier.files), new Promise<void>(resolve => { enough = setTimeout(resolve, LOOK_UP_MS); })])
            .finally(() => clearTimeout(enough));
        }
        // Meanwhile the chat can be gone, or somebody else signed in.
        if (this.loads.get(chatKey) !== asked) return;
        this.loaded.add(chatKey);
        const written = this.drafts.get(chatKey);
        if (earlier) this.drafts.set(chatKey, written ? this.joined(earlier, written) : earlier);
        if (this.unsaved.has(chatKey)) this.timer ??= setTimeout(() => void this.save(), SAVE_DELAY_MS);
      });
      // Asked again when the chat is shown again.
      load.catch(() => { if (this.loads.get(chatKey) === asked) this.loads.delete(chatKey); });
      this.loads.set(chatKey, load);
    }
    return load;
  }

  /** Main keeps no more files than a message can have, and else nothing of the draft. So the earlier ones are all saved, and of those since what has room. */
  private joined(earlier: RemoteDraft, written: RemoteDraft): RemoteDraft {
    const text = [earlier.text, written.text].filter(Boolean).join("\n\n"), before = earlier.files ?? [], since = written.files ?? [];
    /** Each file once. The box counts on its own standing last, and whole. */
    const without = (files: readonly MessageFile[], others: readonly MessageFile[]) => files.filter(file => !others.some(({ attachmentId }) => attachmentId === file.attachmentId));
    const draft = draftOf(text, [...without(before, since), ...since]);
    this.saves.set(draft, draftOf(text, [...before, ...draftFiles(without(since, before), ATTACHMENT_LIMITS.perMessage - before.length)]));
    return draft;
  }

  /** Resolves once everything that could be saved is. */
  save(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const saves = [...this.unsaved].filter(chatKey => this.loaded.has(chatKey)).map(async chatKey => {
      const draft = this.drafts.get(chatKey) ?? NONE;
      this.unsaved.delete(chatKey);
      try { await this.ask(chatKey, { do: "keep-draft", ...this.saves.get(draft) ?? draft }); }
      // It is still in this window, and saved with the next letter.
      catch { this.unsaved.add(chatKey); }
    });
    return this.saving = Promise.all([this.saving, ...saves]).then(() => {});
  }

  /** While the app starts, main can't say yet whose it is. */
  private async earlier(chatKey: string): Promise<RemoteDraft | null> {
    for (let wait = FIRST_RETRY_MS; ; wait *= 2) {
      try {
        const answer = DraftSchema.safeParse(await this.ask(chatKey, { do: "draft" }));
        if (!answer.success) return null;
        const { text, files } = answer.data;
        return saysSomething(text ?? "", files) ? draftOf(text ?? "", files) : null;
      } catch (error) {
        if (wait > LAST_RETRY_MS || error instanceof RemoteRefusedError && error.reason === "storage-locked") throw error;
      }
      await new Promise(resolve => setTimeout(resolve, wait));
    }
  }
}
