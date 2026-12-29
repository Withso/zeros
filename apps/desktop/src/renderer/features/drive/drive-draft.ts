import { mergeLines } from "@zeros/protocol/drive/merge";
import type { DrivePreview, DriveVersion } from "../../platform/drive";

// Compare neighbours, including those across page breaks. Keep the last
// save of the stretch as the version to show, compare and restore.
export function historyRows(versions: DriveVersion[]) {
  const typing = (v: DriveVersion) => v.kind === "saved" && v.who === "person" && !v.chatId;
  return versions.filter((version, i) => {
    const newer = versions[i - 1];
    return (
      !newer ||
      !typing(newer) ||
      !typing(version) ||
      newer.number !== version.number + 1 ||
      newer.when - version.when >= 600000
    );
  });
}

type Save = (value: { base: string; text: string; encoding?: string }) => Promise<DrivePreview>;
type Snapshot = { base?: DrivePreview; text: string; error?: string };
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
  private saving = false;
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
      if (!this.saving && !next.error) this.timer = setTimeout(() => void this.flush(), 500);
    } else pending.delete(this.fileId);
    this.listeners.forEach((listener) => listener());
  }
  type = (text: string) => this.publish({ base: this.state.base, text });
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
  flush = async () => {
    clearTimeout(this.timer);
    const { base, text } = this.state;
    if (this.saving || !base || text === base.content) return;
    this.saving = true;
    try {
      const result = await this.save({ text, base: base.versionId, encoding: base.encoding });
      if (result.kind !== "text" || result.content === undefined) throw Error("Couldn’t read the saved version.");
      // The user can keep typing while the engine combines their save with
      // an agent's. Rebase those keystrokes on the actual returned contents.
      const combined = combine(text, this.state.text, result.content);
      this.saving = false;
      if (combined === null)
        this.publish({ ...this.state, error: "The same lines changed. Save again to keep both copies." });
      else this.publish({ base: result, text: combined });
    } catch (error) {
      this.saving = false;
      this.publish({ ...this.state, error: error instanceof Error ? error.message : "Couldn’t save." });
    }
    const queued = this.queued;
    this.queued = undefined;
    if (queued) this.receive(queued);
  };
}
