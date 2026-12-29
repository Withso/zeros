import { onNativeBeforeQuit } from "../../platform/runtime";
import { mergeLines } from "@zeros/protocol/drive/merge";
import type { DriveFile, DrivePreview } from "../../platform/drive";

type Saved = DrivePreview & { savedFile?: DriveFile };
type Save = (value: { path: string; base: string; text: string; encoding?: string }) => Promise<Saved>;
type Snapshot = { base?: Saved; text: string; error?: string };
const pending = new Map<string, DriveDraft>();
export const pendingDraft = (fileId: string) => pending.get(fileId);

function combine(start: string, current: string, incoming: string) {
  if (current === start) return incoming;
  if (incoming === start || incoming === current) return current;
  const encoder = new TextEncoder();
  const merged = mergeLines(encoder.encode(start), encoder.encode(current), encoder.encode(incoming));
  return merged ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(merged) : null;
}

// Keep only unsaved drafts across navigation. One save per file can be in
// flight. The version and the exact text we read from it always move together.
export class DriveDraft {
  private state: Snapshot = { text: "" };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private saving?: Promise<void>;
  private stopQuit?: () => void;
  private due = 0;
  private queued?: DrivePreview;
  constructor(
    private fileId: string,
    private save: Save,
  ) {}
  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private publish(next: Snapshot) {
    this.state = next;
    clearTimeout(this.timer);
    if (this.saving || next.error || next.base?.content !== next.text) {
      pending.set(this.fileId, this);
      this.stopQuit ??= onNativeBeforeQuit(this.flush);
      if (!this.saving && !next.error)
        this.timer = setTimeout(() => void this.flush(), Math.max(0, this.due - Date.now()));
    } else {
      pending.delete(this.fileId);
      this.stopQuit?.();
      this.stopQuit = undefined;
    }
    this.listeners.forEach((listener) => listener());
  }
  type = (text: string) => {
    this.due = Date.now() + 2000;
    this.publish({ base: this.state.base, text });
  };
  leave = () => {
    if (!this.state.error) void this.flush();
  };
  receive(preview: DrivePreview) {
    if (preview.kind !== "text" || preview.content === undefined) return;
    const last = this.queued ?? this.state.base;
    if (last && (preview.versionId === last.versionId || Number(preview.media.version) < Number(last.media.version)))
      return;
    if (this.saving) {
      this.queued = preview;
      return;
    }
    const { base, text, error } = this.state;
    const combined = base ? combine(base.content!, text, preview.content) : preview.content;
    // A conflict still needs the old base so the engine can keep both files.
    if (combined !== null) this.publish({ base: preview, text: combined, error });
  }
  flush = async (): Promise<void> => {
    clearTimeout(this.timer);
    if (this.saving) {
      await this.saving;
      if (!this.state.error) await this.flush();
      return;
    }
    const { base, text } = this.state;
    if (!base || text === base.content) return;
    this.saving = this.write(base, text);
    await this.saving;
  };
  private async write(base: DrivePreview, text: string) {
    try {
      const result = await this.save({ text, path: base.path, base: base.versionId, encoding: base.encoding });
      if (result.kind !== "text" || result.content === undefined) throw Error("Couldn’t read the saved version.");
      // The user can keep typing while the engine combines their save with
      // an agent's. Rebase those keystrokes on the actual returned contents.
      const combined = combine(text, this.state.text, result.content);
      this.saving = undefined;
      if (combined === null)
        this.publish({ ...this.state, error: "The same lines changed. Save again to keep both copies." });
      else this.publish({ base: result, text: combined });
    } catch (error) {
      this.saving = undefined;
      this.publish({ ...this.state, error: error instanceof Error ? error.message : "Couldn’t save." });
    }
    const queued = this.queued;
    this.queued = undefined;
    if (queued) this.receive(queued);
  }
}
