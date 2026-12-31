// Every download of a page in the built-in browser goes through here: the
// person's Browser tabs, separate preview windows and the agent's pages. A
// page never writes to the person's folder. Its file loads into a private
// folder and moves over when it is whole, under a name the page only suggests.

import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { access, constants, mkdir, rename, stat, statfs, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import type { DownloadItem } from "electron";

import type { DownloadFailure, DownloadPermission, DownloadView } from "../../shared/browser-downloads";
import { downloadFileName, splitFileName } from "./files";
import { isCopyNote, placeDownload, sweepDownloads } from "./place-download";

/** Files one click may start. */
export const MAX_FILES_PER_CLICK = 10;
/** Fewer than the cards a tab keeps, so no question is left without one. */
const MAX_OPEN_QUESTIONS = 10;
const PROGRESS_MS = 1_000;
const TITLE_WAIT_MS = 1_000;
const MAX_REMEMBERED = 40;
const NEARLY_FULL_BYTES = 1024 * 1024;
/** A disk of the network that is gone may never answer. */
const FOLDER_WAIT_MS = 10_000;

/** A page that downloads can come from. */
export interface DownloadSource {
  /** One per tab or agent session. */
  key: string;
  /** Whether this file comes from another click than the page's last one. */
  isNewClick(gesture: boolean): boolean;
  /** Where a file comes from, as the person knows it; null when only the tab
   * knows. `url` is the file's own address. */
  site(url: string): string | null;
  /** The page's title, for a file without a name. */
  title(): Promise<string> | string;
  show(view: DownloadView): void;
  /** The person pressed a button of the card, which isn't a click in the page. */
  answered?(): void;
  /** Only for the agent's pages. */
  limits?: { bytes: number; ms: number };
  /** The agent reads its own copy; this names it. */
  keep?(name: string): string;
}

export type DownloadOutcome =
  | { state: "saved"; name: string; savedTo: string; kept: string | null; bytes: number; mimeType: string }
  /** Loaded, but not in the person's folder. */
  | { state: "failed"; name: string; failure: DownloadFailure; kept: string | null; bytes: number; mimeType: string }
  | { state: "denied" | "off" | "limit" | "stopped"; name: string };

interface DownloadFile {
  item: DownloadItem;
  part: string;
  name: string;
  unnamed: boolean;
  site: string | null;
  state: "waiting" | "loading" | "placing" | "ended";
  received: number;
  total: number;
  /** Ended, or stopped getting data, while its question was open. */
  completed: boolean;
  interrupted: boolean;
  /** Its page was left before it could ask. */
  outdated: boolean;
  timer?: NodeJS.Timeout;
  /** Ends the copy to the person's folder. */
  placing?: AbortController;
  bytes: number;
  mimeType: string;
  /** In the person's folder. */
  saved: boolean;
  end(outcome: DownloadOutcome): void;
  detach(): void;
}

interface DownloadGroup {
  id: string;
  source: DownloadSource;
  state: "ask" | "loading" | "ended";
  asked: boolean;
  files: DownloadFile[];
  site: string | null;
  folder: string;
  saved: string[];
  savedBytes: number;
  failed: { name: string; failure: DownloadFailure }[];
  shownAt: number;
}

/** What one click of a page started so far. */
interface ClickBudget {
  files: number;
  refused: boolean;
  limitShown: boolean;
  offShown: boolean;
  group: DownloadGroup | null;
}

const FRESH = { files: 0, refused: false, limitShown: false, offShown: false };

export interface BrowserDownloadsOptions {
  /** Private folder for files that are still loading. */
  savingRoot: string;
  setting: { read(): Promise<{ permission: DownloadPermission; folder: string }> };
  /** The Mac's own Downloads folder is made when it is missing, no other. */
  downloadsFolder: () => string;
  mark: (file: string) => Promise<unknown>;
  place?: typeof placeDownload;
  freeBytes?: (folder: string) => Promise<number>;
  usable?: (folder: string) => Promise<boolean>;
  folderWaitMs?: number;
  now?: () => number;
}

const free = async (folder: string) => {
  const disk = await statfs(folder);
  return disk.bavail * disk.bsize;
};

export class BrowserDownloads {
  private readonly run = randomUUID();
  private readonly folder: string;
  private readonly groups = new Map<string, DownloadGroup>();
  /** Files that wait for the setting and have no group yet. */
  private readonly arriving = new Map<DownloadFile, DownloadSource>();
  private readonly budgets = new Map<string, ClickBudget>();
  private readonly closed = new WeakSet<DownloadSource>();
  private readonly savedPaths = new Map<string, string>();
  private admissions: Promise<void>;
  private disposed = false;

  constructor(private readonly options: BrowserDownloadsOptions) {
    this.folder = join(options.savingRoot, this.run);
    this.admissions = sweepDownloads(options.savingRoot, this.run).catch(() => undefined);
  }

  /** Takes a download over. Call it inside `will-download`: Chromium starts
   * writing right after. */
  start(item: DownloadItem, source: DownloadSource): Promise<DownloadOutcome> {
    const isNewClick = source.isNewClick(item.hasUserGesture());
    const name = downloadFileName(item.getFilename());
    return new Promise((end) => {
      const file = this.stage(item, source, name, end);
      if (!file) {
        source.show(this.lone(source, name, { state: "failed", failure: "not-saved" }));
        end({ state: "failed", name, failure: "not-saved", kept: null, bytes: 0, mimeType: "" });
        return;
      }
      this.arriving.set(file, source);
      this.admissions = this.admissions
        .then(() => this.admit(file, source, isNewClick))
        .catch(() => this.drop(file, "stopped"))
        .finally(() => this.arriving.delete(file));
    });
  }

  /** The person's answer. `count` is how many files they were asked about: if
   * another one came meanwhile, the question stays and says so. */
  answer(id: string, allow: boolean, count?: number): boolean {
    const group = this.groups.get(id);
    if (!group || group.state !== "ask") return false;
    group.source.answered?.();
    if (!allow) {
      const budget = this.budgets.get(group.source.key);
      if (budget?.group === group) budget.refused = true;
      this.refuse(group);
      return true;
    }
    if (count !== undefined && count !== openFiles(group).length) {
      group.source.show(this.view(group, "ask"));
      return false;
    }
    group.state = "loading";
    this.showProgress(group);
    void this.options.setting
      .read()
      .then(({ folder }) => {
        group.folder = folder;
        return this.load(group, group.files);
      })
      .catch(() => this.stop(id));
    return true;
  }

  /** Stop on a card: what is loading ends, what is saved stays. */
  stop(id: string): boolean {
    const group = this.groups.get(id);
    if (!group || group.state !== "loading") return false;
    group.source.answered?.();
    for (const file of group.files) this.drop(file, "stopped");
    this.settle(group);
    return true;
  }

  /** Ends all that the page asks and loads. */
  stopAll(source: DownloadSource): void {
    for (const [file, from] of [...this.arriving]) if (from === source) this.drop(file, "stopped");
    for (const group of [...this.groups.values()]) {
      if (group.source !== source) continue;
      if (group.state === "ask") this.refuse(group);
      else this.stop(group.id);
    }
  }

  /** The page is gone: its open questions count as no. What the person
   * already started goes on unless `stopLoading`. */
  leave(source: DownloadSource, { stopLoading }: { stopLoading: boolean }): void {
    this.closed.add(source);
    this.budgets.delete(source.key);
    if (stopLoading) this.stopAll(source);
    else this.dropQuestions(source);
  }

  /** The person left what the page still asks unanswered. What loads goes on,
   * and the page may ask anew. */
  dropQuestions(source: DownloadSource): void {
    for (const [file, from] of this.arriving) if (from === source) file.outdated = true;
    const budget = this.budgets.get(source.key);
    for (const group of [...this.groups.values()]) {
      if (group.source !== source || group.state !== "ask") continue;
      if (budget?.group === group) budget.files -= group.files.length;
      this.refuse(group);
    }
  }

  /** Downloads were turned off: open questions go. */
  refuseAll(): void {
    for (const group of [...this.groups.values()]) if (group.state === "ask") this.refuse(group, "off");
  }

  /** The person chose another setting, so an earlier no counts no more. */
  startAfresh(): void {
    for (const budget of this.budgets.values()) Object.assign(budget, FRESH);
  }

  /** Pages with a file that arrives, waits or loads. */
  sources(): DownloadSource[] {
    return [...new Set([...this.arriving.values(), ...[...this.groups.values()].map(({ source }) => source)])];
  }

  /** What a new window has to show again. */
  views(): { source: DownloadSource; view: DownloadView }[] {
    return [...this.groups.values()]
      .filter((group) => group.state !== "ended")
      .map((group) => ({
        source: group.source,
        view: this.view(group, group.state === "ask" ? "ask" : "progress"),
      }));
  }

  savedPath(id: string): string | null {
    return this.savedPaths.get(id) ?? null;
  }

  /** The app quits: nothing half loaded stays. */
  dispose(): void {
    this.disposed = true;
    for (const file of [...this.arriving.keys()]) this.drop(file, "stopped");
    for (const group of [...this.groups.values()]) for (const file of group.files) this.drop(file, "stopped");
    this.groups.clear();
    try {
      for (const name of readdirSync(this.folder)) {
        // A copy that is under way ends with the app, and its note tells the
        // next start where it is.
        if (!isCopyNote(name)) rmSync(join(this.folder, name), { force: true });
      }
    } catch {
      // The next start removes it.
    }
  }

  private stage(
    item: DownloadItem,
    source: DownloadSource,
    name: string,
    end: (outcome: DownloadOutcome) => void,
  ): DownloadFile | null {
    const part = join(this.folder, randomUUID());
    try {
      if (this.disposed) throw new Error("The app is quitting.");
      mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      item.setSavePath(part);
    } catch {
      item.cancel();
      return null;
    }
    item.pause();
    const file: DownloadFile = {
      item,
      part,
      name,
      unnamed: isUnnamed(item.getURL(), name),
      site: source.site(item.getURL()),
      state: "waiting",
      received: 0,
      total: Math.max(0, item.getTotalBytes()),
      completed: false,
      interrupted: false,
      outdated: false,
      bytes: 0,
      mimeType: item.getMimeType() || "application/octet-stream",
      saved: false,
      end,
      detach: () => undefined,
    };
    const updated = (_event: unknown, state: string) => {
      file.received = Math.max(0, item.getReceivedBytes());
      file.total = Math.max(0, item.getTotalBytes());
      this.updated(file, state === "interrupted");
    };
    const done = (_event: unknown, state: string) => {
      file.received = Math.max(file.received, item.getReceivedBytes());
      this.done(file, state === "completed");
    };
    item.on("updated", updated);
    item.once("done", done);
    file.detach = () => {
      item.off("updated", updated);
      item.off("done", done);
    };
    return file;
  }

  private async admit(file: DownloadFile, source: DownloadSource, isNewClick: boolean): Promise<void> {
    if (file.unnamed) file.name = await namedAfter(source, file.name);
    const { permission, folder } = await this.options.setting.read();
    if (hasEnded(file)) return;
    if (this.disposed || this.closed.has(source)) return this.drop(file, "stopped");
    if (file.outdated && permission === "ask") return this.drop(file, "denied");

    let budget = this.budgets.get(source.key);
    if (!budget || isNewClick) {
      budget = { ...FRESH, group: null };
      this.budgets.set(source.key, budget);
    }
    if (permission === "never") {
      if (!budget.offShown) {
        budget.offShown = true;
        source.show(this.lone(source, file.name, { id: `off:${source.key}`, state: "off", site: file.site }));
      }
      return this.drop(file, "off");
    }
    if (budget.refused) return this.drop(file, "denied");
    if (budget.files >= MAX_FILES_PER_CLICK) {
      if (!budget.limitShown) {
        budget.limitShown = true;
        source.show(this.lone(source, file.name, { id: `limit:${source.key}`, state: "limit", site: file.site }));
      }
      return this.drop(file, "limit");
    }
    budget.files += 1;

    const asks = permission === "ask";
    let group = budget.group;
    // An answered question covers only the files it named.
    if (!group || group.asked !== asks || (asks && group.state !== "ask")) {
      group = {
        id: `download-${randomUUID()}`,
        source,
        state: asks ? "ask" : "loading",
        asked: asks,
        files: [],
        site: file.site,
        folder,
        saved: [],
        savedBytes: 0,
        failed: [],
        shownAt: 0,
      };
      budget.group = group;
      if (asks) this.boundQuestions(source);
    }
    this.groups.set(group.id, group);
    group.files.push(file);
    if (source.limits && file.total > source.limits.bytes) {
      this.fail(group, file, "too-large");
      this.settle(group);
      return;
    }
    if (asks) {
      source.show(this.view(group, "ask"));
      return;
    }
    group.state = "loading";
    group.folder = folder;
    void this.load(group, [file]);
  }

  private async load(group: DownloadGroup, files: readonly DownloadFile[]): Promise<void> {
    const usable = await this.usable(group.folder);
    for (const file of files) {
      if (file.state !== "waiting") continue;
      if (!usable && !group.source.keep) {
        this.fail(group, file, "not-saved");
      } else if (file.completed) {
        void this.finish(group, file);
      } else if (file.interrupted && !canResume(file.item)) {
        this.fail(group, file, await this.whyStopped(file));
      } else {
        file.state = "loading";
        file.interrupted = false;
        const limit = group.source.limits?.ms;
        if (limit) {
          file.timer = setTimeout(() => {
            this.fail(group, file, "timed-out");
            this.settle(group);
          }, limit);
          file.timer.unref?.();
        }
        file.item.resume();
      }
    }
    this.settle(group);
  }

  private groupOf(file: DownloadFile): DownloadGroup | undefined {
    for (const group of this.groups.values()) if (group.files.includes(file)) return group;
    return undefined;
  }

  private updated(file: DownloadFile, interrupted: boolean): void {
    if (file.state === "waiting") file.interrupted = interrupted;
    if (file.state !== "loading") return;
    const group = this.groupOf(file);
    if (!group) return;
    const limit = group.source.limits?.bytes;
    if (limit && file.received > limit) {
      this.fail(group, file, "too-large");
      this.settle(group);
    } else if (interrupted) {
      // Chromium waits here for a resume that nobody would press.
      file.state = "placing";
      void this.whyStopped(file).then((failure) => {
        this.fail(group, file, failure);
        this.settle(group);
      });
    } else {
      this.settle(group);
    }
  }

  private done(file: DownloadFile, completed: boolean): void {
    if (file.state === "waiting") {
      file.completed = completed;
      file.interrupted = !completed;
      return;
    }
    if (file.state !== "loading") return;
    const group = this.groupOf(file);
    if (!group) return;
    if (completed) void this.finish(group, file);
    else {
      this.fail(group, file, "interrupted");
      this.settle(group);
    }
  }

  private async finish(group: DownloadGroup, file: DownloadFile): Promise<void> {
    clearTimeout(file.timer);
    file.detach();
    file.state = "placing";
    const { signal } = (file.placing = new AbortController());
    const { source } = group;
    let part = file.part;
    let kept: string | null = null;
    try {
      const { size } = await stat(part);
      file.bytes = size;
      if (source.limits && size > source.limits.bytes) {
        this.fail(group, file, "too-large");
        return;
      }
      await this.options.mark(part);
      signal.throwIfAborted();
      if (source.keep) {
        const own = source.keep(file.name);
        await rename(part, own);
        part = kept = own;
      }
      const savedTo = await (this.options.place ?? placeDownload)({
        source: part,
        folder: group.folder,
        name: file.name,
        journalRoot: this.folder,
        keepSource: kept !== null,
        mark: this.options.mark,
        signal,
      });
      if (signal.aborted) {
        // Stopped in its last moment: the person was told that nothing stays.
        await unlink(savedTo).catch(() => undefined);
        throw signal.reason;
      }
      file.state = "ended";
      file.saved = true;
      group.saved.push(savedTo);
      group.savedBytes += size;
      file.end({ state: "saved", name: basename(savedTo), savedTo, kept, bytes: size, mimeType: file.mimeType });
    } catch {
      if (signal.aborted && kept) await unlink(kept).catch(() => undefined);
      this.fail(group, file, "not-saved", kept);
    } finally {
      this.settle(group);
    }
  }

  private fail(group: DownloadGroup, file: DownloadFile, failure: DownloadFailure, kept: string | null = null): void {
    if (hasEnded(file)) return;
    this.discard(file);
    group.failed.push({ name: file.name, failure });
    file.end({ state: "failed", name: file.name, failure, kept, bytes: file.bytes, mimeType: file.mimeType });
  }

  private drop(file: DownloadFile, state: "denied" | "off" | "limit" | "stopped"): void {
    if (hasEnded(file)) return;
    this.discard(file);
    file.end({ state, name: file.name });
  }

  private discard(file: DownloadFile): void {
    clearTimeout(file.timer);
    file.state = "ended";
    file.detach();
    file.placing?.abort();
    this.arriving.delete(file);
    try {
      file.item.cancel();
    } catch {
      // Chromium already let it go.
    }
    // A cancel after an interruption leaves the part behind.
    void unlink(file.part).catch(() => undefined);
  }

  private boundQuestions(source: DownloadSource): void {
    const open = [...this.groups.values()].filter((group) => group.source === source && group.state === "ask");
    for (const oldest of open.slice(0, Math.max(0, open.length - MAX_OPEN_QUESTIONS + 1))) this.refuse(oldest);
  }

  private refuse(group: DownloadGroup, state: "denied" | "off" = "denied"): void {
    for (const file of group.files) this.drop(file, state);
    group.state = "ended";
    this.groups.delete(group.id);
    group.source.show(this.view(group, "gone"));
  }

  /** Shows where the group stands, and ends it when all its files have. */
  private settle(group: DownloadGroup): void {
    if (group.state === "ended" || this.disposed) return;
    if (openFiles(group).length > 0) {
      if (group.state === "ask" || (group.shownAt !== 0 && this.now() - group.shownAt < PROGRESS_MS)) return;
      this.showProgress(group);
      return;
    }
    group.state = "ended";
    this.groups.delete(group.id);
    const { saved, failed, source } = group;
    if (saved.length > 0) {
      this.remember(group.id, saved[saved.length - 1]!);
      source.show({
        ...this.view(group, "done"),
        fileName: basename(saved[saved.length - 1]!),
        count: saved.length,
        receivedBytes: group.savedBytes,
        totalBytes: group.savedBytes,
      });
    }
    if (failed.length > 0) {
      source.show({
        ...this.view(group, "failed"),
        id: saved.length > 0 ? `${group.id}:failed` : group.id,
        fileName: failed[0]!.name,
        count: failed.length,
        failure: failed.some(({ failure }) => failure === "not-saved") ? "not-saved" : failed[0]!.failure,
      });
    }
    if (saved.length === 0 && failed.length === 0) source.show(this.view(group, "gone"));
  }

  private showProgress(group: DownloadGroup): void {
    group.shownAt = this.now();
    group.source.show(this.view(group, "progress"));
  }

  private view(group: DownloadGroup, state: DownloadView["state"]): DownloadView {
    const files = state === "ask" ? openFiles(group) : group.files.filter((file) => file.saved || file.state !== "ended");
    const totals = files.map((file) => file.total);
    return {
      id: group.id,
      state,
      fileName: (files[0] ?? group.files[0])?.name ?? "download",
      count: Math.max(1, files.length),
      site: group.site,
      receivedBytes: files.reduce((sum, file) => sum + file.received, 0),
      totalBytes: totals.length > 0 && totals.every((total) => total > 0) ? totals.reduce((sum, total) => sum + total, 0) : 0,
      folder: basename(group.folder) || group.folder,
    };
  }

  private lone(source: DownloadSource, fileName: string, view: Partial<DownloadView>): DownloadView {
    return {
      id: `download-${randomUUID()}`,
      state: "failed",
      fileName,
      count: 1,
      site: null,
      receivedBytes: 0,
      totalBytes: 0,
      folder: basename(this.options.downloadsFolder()),
      ...view,
    };
  }

  private usable(folder: string): Promise<boolean> {
    return new Promise((done) => {
      const timer = setTimeout(() => done(false), this.options.folderWaitMs ?? FOLDER_WAIT_MS);
      timer.unref?.();
      void (this.options.usable?.(folder) ?? this.canSaveTo(folder)).then(done, () => done(false)).finally(() => clearTimeout(timer));
    });
  }

  private async canSaveTo(folder: string): Promise<boolean> {
    try {
      if (folder === this.options.downloadsFolder()) await mkdir(folder, { recursive: true });
      if (!(await stat(folder)).isDirectory()) return false;
      await access(folder, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** A full disk and a lost connection look alike to Chromium. */
  private async whyStopped(file: DownloadFile): Promise<DownloadFailure> {
    try {
      const left = await (this.options.freeBytes ?? free)(this.folder);
      const missing = Math.max(0, file.total - file.received);
      return left < Math.max(NEARLY_FULL_BYTES, missing) ? "not-saved" : "interrupted";
    } catch {
      return "interrupted";
    }
  }

  private remember(id: string, path: string): void {
    this.savedPaths.set(id, path);
    while (this.savedPaths.size > MAX_REMEMBERED) {
      const oldest = this.savedPaths.keys().next().value;
      if (oldest === undefined) break;
      this.savedPaths.delete(oldest);
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

const hasEnded = (file: DownloadFile) => file.state === "ended";
const openFiles = (group: DownloadGroup) => group.files.filter((file) => !hasEnded(file));

function canResume(item: DownloadItem): boolean {
  try {
    return item.canResume();
  } catch {
    // Chromium already let it go.
    return false;
  }
}

/** Chromium names a file the page left unnamed by its `blob:` id, or
 * "download". */
function isUnnamed(url: string, name: string): boolean {
  const { stem } = splitFileName(name);
  if (url.startsWith("blob:")) return stem === "download" || url.toLowerCase().endsWith(`/${stem.toLowerCase()}`);
  return url.startsWith("data:") && stem === "download";
}

async function namedAfter(source: DownloadSource, name: string): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const title = await Promise.race([
    Promise.resolve().then(() => source.title()).catch(() => ""),
    new Promise<string>((done) => {
      timer = setTimeout(() => done(""), TITLE_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  const { ending } = splitFileName(name);
  return downloadFileName(`${title.replace(/[/\\]/g, "-").trim() || "download"}${ending}`);
}
