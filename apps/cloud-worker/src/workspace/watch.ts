import { managedDrive } from "./sync-context";
import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandRunner } from "./commands";
import type { WorkspaceScope } from "./scope";

/** How often one scan reads its folders while it finds one replaced. */
const WATCH_ROUNDS = 3;

/** Watch only directories Git exposes to the UI, bounded independently of
 * ignored dependency trees. HEAD polling also catches packed/external refs.
 *
 * A watch hangs on a folder, not on its path. Once a started machine has loaded its files, the provider puts the real
 * home folder in the place of the one it showed until then: no event tells of it, and every older watch hears nothing
 * of what is written under the path from then on. So each watch remembers its folder, and a look every 3 seconds
 * compares the checkout's and Git's. */
export class CheckoutWatch {
  private readonly watchers = new Map<string, Held>();
  private gitDirectory?: string;
  private timer?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private pending = Promise.resolve();
  private disposed = false;
  private refresh = false;
  constructor(private readonly scope: WorkspaceScope, private readonly run: CommandRunner, private readonly changed: (content: boolean) => Promise<void>,
    private readonly options: { pollingAllowed?(): boolean; activity?(): void; lossy?(): void; watchContext?(): boolean } = {}) {}

  async start(): Promise<void> {
    await this.scan();
    this.heartbeat = setInterval(() => this.schedule(false), 3000); this.heartbeat.unref?.();
  }
  schedule(content = true): void {
    if (this.disposed) return;
    if (content) this.options.activity?.();
    this.refresh ||= content;
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = undefined; this.drain(); }, 100); this.timer.unref?.();
  }
  private drain(): void {
    const content = this.refresh; this.refresh = false;
    this.pending = this.pending.then(async () => {
      if (this.disposed || this.options.pollingAllowed?.() === false) return;
      const scan = content || await this.replaced();
      // The message goes out after the new watches stand, so it also covers what changed before them.
      if (scan && await this.scan()) this.options.lossy?.();
      await this.changed(scan);
    }).catch(() => {});
  }
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.drain(); }
    await this.pending;
  }
  async dispose(): Promise<void> {
    this.disposed = true; clearTimeout(this.timer); clearInterval(this.heartbeat);
    for (const { watcher } of this.watchers.values()) watcher?.close(); this.watchers.clear();
    await this.pending;
  }
  /** Whether the checkout's or Git's path leads to another folder than the one watched. */
  private async replaced(): Promise<boolean> {
    for (const path of [this.scope.root, this.gitDirectory]) {
      const now = path && await folderAt(path);
      if (now && place(now) !== place(this.watchers.get(path)?.folder ?? "")) return true;
    }
    return false;
  }
  /** True when the checkout or its Git folder was replaced since the last scan: events were lost. */
  private async scan(): Promise<boolean> {
    const paths = new Set([this.scope.root]);
    try {
      const [files, gitDir] = await Promise.all([
        this.run("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], { readOnly: true }),
        this.run("git", ["rev-parse", "--absolute-git-dir"], { readOnly: true }),
      ]);
      this.gitDirectory = gitDir.stdout.trim() || this.gitDirectory;
      if (this.gitDirectory) paths.add(this.gitDirectory);
      for (const file of files.stdout.split("\0").filter(Boolean)) {
        let path = dirname(this.scope.path(file));
        while (path !== this.scope.root && paths.size < 2048) { paths.add(path); path = dirname(path); }
      }
    } catch {
      // HEAD polling remains available while a checkout is unavailable; what was watched stays so.
      for (const path of this.watchers.keys()) paths.add(path);
    }
    // Order 3: Git ignores .context, but a syncing Mac mirrors it; watch it only then.
    if (this.options.watchContext?.()) for (const path of await contextDirectories(join(this.scope.root, ".context"))) paths.add(path);
    for (const [path, { watcher }] of this.watchers) if (!paths.has(path)) { watcher?.close(); this.watchers.delete(path); }
    const all = [...paths];
    let replaced = false;
    // The folders are read side by side: when one shows a replacement, another may have been read just before it. Only
    // what is read after that surely shows the new folders, so the next round reads all of them again.
    for (let round = 0, again = true; again && round < WATCH_ROUNDS; round++) {
      again = false;
      const folders = await Promise.all(all.map(folderAt));
      if (this.disposed) return false;
      const set = all.filter((path, index) => {
        const folder = folders[index]!, held = this.watchers.get(path);
        if (held?.folder === folder && (held.watcher || !folder)) return false;
        // Away for now: its watch still hears the old folder, and the look finds the next one.
        if (!folder && held && this.own(path)) return false;
        if (held?.folder && place(held.folder) !== place(folder) && this.own(path)) replaced = again = true;
        held?.watcher?.close();
        this.watchers.set(path, { folder, watcher: folder ? this.watch(path) : undefined });
        return !!folder;
      });
      // A folder replaced while its watch was being set: the watch may hang on either.
      const after = await Promise.all(set.map(folderAt));
      if (this.disposed) return false;
      if (set.some((path, index) => after[index] !== this.watchers.get(path)?.folder)) again = true;
    }
    return replaced;
  }
  private own(path: string): boolean { return path === this.scope.root || path === this.gitDirectory; }
  private watch(path: string): FSWatcher | undefined {
    try {
      const watcher = watch(path, { persistent: false }, () => this.schedule(true));
      // A failed watcher may have dropped events: a mirror must not trust deltas across it.
      watcher.on("error", () => {
        watcher.close();
        if (this.watchers.get(path)?.watcher === watcher) this.watchers.delete(path);
        this.options.lossy?.();
      });
      return watcher;
    } catch { return undefined; /* Missing/raced directories are retried on the next change. */ }
  }
}

/** A watch and the folder it hangs on; "" while its path leads nowhere. */
interface Held { folder: string; watcher?: FSWatcher }

/** The folder a path leads to now, "" for none. Some file systems give a new folder a deleted one's number at once, so
 * its time of creation belongs to it. */
async function folderAt(path: string): Promise<string> {
  const info = await stat(path, { bigint: true }).catch(() => undefined);
  return info ? `${info.dev}:${info.ino}:${info.birthtimeNs}` : "";
}
/** Device and number alone. Not every file system keeps the time of creation still: it may renew a watch, never end
 * what a Mac knows. */
const place = (folder: string): string => folder.slice(0, folder.lastIndexOf(":"));

/** `.context` and its subdirectories the sync walks: no symlinks, attachments or nested repositories; bounded. */
async function contextDirectories(base: string, limit = 512): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string, top: boolean): Promise<void> => {
    const info = await lstat(directory).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory() || found.length >= limit) return;
    const names = await readdir(directory).catch(() => [] as string[]);
    if (!top && names.includes(".git")) return;
    found.push(directory);
    for (const name of names.sort()) if (!(top && (name === "attachments" || await managedDrive(base, name)))) await visit(join(directory, name), false);
  };
  await visit(base, true);
  return found;
}
