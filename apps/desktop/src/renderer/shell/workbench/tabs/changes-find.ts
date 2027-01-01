import type { FileDiffMetadata } from "@pierre/diffs";
import { countMatches } from "@/renderer/features/agent/find/find-text";
import { DiffRows, type DiffLayout, type DiffSide, type UnfoldedLines } from "@/renderer/features/code-review/diff-selection";
import { parseFindQuery, type FindQuery } from "@/renderer/shared/lib/find-query";
import type { FindResult } from "@/renderer/shared/ui/find-bar";
import type { WorkspaceFileDiffQuery } from "../../workspace-file-data-cache";
import {
  cachedInitialChangesDiff, changesDiffDataKey, changesDiffDataWeight, loadChangesDiffData,
  peekChangesDiffData, retainChangesDiffData, showsChangesImages, type ChangesDiffData,
} from "./changes-diff-data";
import type { ChangedFile } from "./changes-parse";
import { hashString } from "./use-viewed-files";

export interface ChangesFindSource {
  files: readonly ChangedFile[];
  cwd: string;
  layout: DiffLayout;
  expanded?: WeakMap<FileDiffMetadata, UnfoldedLines>;
  refreshKey: number;
  queryForFile(file: ChangedFile): WorkspaceFileDiffQuery;
}

interface MatchingLine {
  id: string;
  side: DiffSide;
  line: number;
  otherLine?: number;
  hash: string;
  first: number;
  count: number;
}

export interface ChangesHit extends MatchingLine {
  occurrence: number;
}

interface Matches {
  lines: MatchingLine[];
  total: number;
  skipped: number;
}

const empty = (): Matches => ({ lines: [], total: 0, skipped: 0 });
const REFRESH_MS = 1000;
const SCAN_SLICE_MS = 5;
const BATCH_SIZE = 3;
const yieldToInput = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function hitAt(matches: Matches, index: number): ChangesHit | undefined {
  let low = 0;
  let high = matches.lines.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    const line = matches.lines[middle];
    if (index < line.first) high = middle;
    else if (index >= line.first + line.count) low = middle + 1;
    else return { ...line, occurrence: index - line.first };
  }
}

function relocate(matches: Matches, previous: ChangesHit | undefined): number {
  if (!previous) return 0;
  const candidates = matches.lines.filter(line => line.id === previous.id && line.side === previous.side);
  const same = candidates.filter(line => line.hash === previous.hash);
  const nearest = same.reduce<MatchingLine | undefined>((best, line) =>
    !best || Math.abs(line.line - previous.line) < Math.abs(best.line - previous.line) ? line : best, undefined);
  const found = nearest ?? candidates.find(line => line.line === previous.line);
  return found ? found.first + Math.min(previous.occurrence, found.count - 1) : Math.min(previous.first, matches.total - 1);
}

/** Only the active search retains extra patch entries. They stay in the viewer's
 * cache, so revealing a lazy card doesn't issue another file read. */
class SearchPatches {
  private retained = new Map<string, () => void>();
  private weight = 0;

  async read(source: ChangesFindSource, file: ChangedFile, signal: AbortSignal): Promise<ChangesDiffData | undefined> {
    if (file.binary || file.tooLarge || showsChangesImages(file)) return;
    const seed = cachedInitialChangesDiff(file);
    if (!seed.loading) return seed;
    const query = source.queryForFile(file);
    const key = changesDiffDataKey(query, file, source.refreshKey, "patch");
    const release = this.retained.has(key) ? undefined : retainChangesDiffData(key);
    try {
      const data = peekChangesDiffData(key) ?? await loadChangesDiffData(key, query, file, source.cwd, "patch", false, signal);
      if (release && !signal.aborted && !this.retained.has(key) && this.retained.size < 256) {
        const weight = changesDiffDataWeight(data);
        if (this.weight + weight <= 32 * 1024 * 1024) {
          this.weight += weight;
          this.retained.set(key, release);
        }
      }
      return data;
    } finally {
      if (release && this.retained.get(key) !== release) release();
    }
  }

  release() {
    for (const release of this.retained.values()) release();
    this.retained.clear();
    this.weight = 0;
  }
}

export class ChangesFind {
  private patches = new SearchPatches();
  private pending?: AbortController;
  private refresh?: ReturnType<typeof setTimeout>;
  private lastScan = 0;
  private matches = empty();
  private fileOrder: string[] = [];
  private revealed = false;
  private index = 0;
  private searching = false;
  private recount = false;
  private wrapBack = false;
  query: FindQuery | null = null;

  constructor(
    private source: ChangesFindSource,
    private report: (result: FindResult) => void,
    private reveal: (hit: ChangesHit) => void,
  ) {}

  get current() {
    return hitAt(this.matches, this.index);
  }

  find(text: string) {
    this.query = parseFindQuery(text);
    this.matches = empty();
    this.revealed = false;
    this.index = 0;
    this.wrapBack = false;
    this.start(true);
  }

  update(source: ChangesFindSource) {
    if (this.source.refreshKey !== source.refreshKey) this.patches.release();
    this.source = source;
    if (!this.query || this.refresh) return;
    // Let a slow scan finish even if edits arrive faster than the file reads.
    if (this.searching) {
      this.recount = true;
      return;
    }
    const delay = Math.max(0, this.lastScan + REFRESH_MS - Date.now());
    this.refresh = setTimeout(() => this.start(false), delay);
  }

  private start(navigate: boolean) {
    clearTimeout(this.refresh);
    this.refresh = undefined;
    this.recount = false;
    this.pending?.abort();
    this.searching = !!this.query;
    this.emit();
    if (!this.query) {
      this.patches.release();
      return;
    }
    this.pending = new AbortController();
    this.lastScan = Date.now();
    void this.scan(this.source, this.query, this.pending.signal, navigate);
  }

  step(direction: 1 | -1) {
    const { total } = this.matches;
    this.wrapBack = this.searching && direction === -1 && this.index === 0;
    if (this.wrapBack || !total) return;
    this.index = (this.index + direction + total) % total;
    this.emit();
    this.revealed = true;
    this.reveal(this.current!);
  }

  private emit() {
    const { total, skipped } = this.matches;
    this.report({ position: total ? this.index + 1 : 0, total, skipped, exact: true, more: this.searching, searching: this.searching });
  }

  private async scan(source: ChangesFindSource, query: FindQuery, signal: AbortSignal, navigate: boolean) {
    const matches = empty();
    const { files, layout } = source;
    let deadline = performance.now() + SCAN_SLICE_MS;
    const publish = (done: boolean) => {
      if (!navigate && !done) return;
      const first = navigate && !this.revealed && !this.recount && !this.wrapBack && matches.total > 0;
      const last = done && this.wrapBack && matches.total > 0;
      const previous = !navigate && this.revealed ? this.current : undefined;
      const removed = previous && matches.total > 0 && !files.some(file => file.path === previous.id);
      if (last) this.index = matches.total - 1;
      else if (removed) {
        // Earlier files may have gained hits, so the old match number isn't a position in the list.
        const after = new Set(this.fileOrder.slice(this.fileOrder.indexOf(previous.id) + 1));
        this.index = matches.lines.find(line => after.has(line.id))?.first ?? matches.total - 1;
      } else if (!navigate) this.index = Math.max(0, relocate(matches, this.current));
      if (done) {
        this.wrapBack = false;
        this.fileOrder = files.map(file => file.path);
      }
      this.matches = matches;
      this.searching = !done;
      this.emit();
      if (first || last || removed) {
        this.revealed = true;
        this.reveal(this.current!);
      }
    };
    for (let offset = 0; offset < files.length; offset += BATCH_SIZE) {
      const batch = files.slice(offset, offset + BATCH_SIZE);
      const reads = batch.map(file => this.patches.read(source, file, signal).catch(() => undefined));
      for (const [i, file] of batch.entries()) {
        const value = await reads[i];
        if (signal.aborted) return;
        const rows = value?.fileDiff ? DiffRows.ofDiff(value.fileDiff, layout, source.expanded?.get(value.fileDiff))
          : value?.conflictFile ? DiffRows.ofFile(value.conflictFile.contents) : null;
        if (!rows) {
          if (!value || !["File metadata changed", "Empty file", "No textual changes", "Only whitespace changed"].includes(value.message ?? ""))
            matches.skipped++;
          continue;
        }
        const visit = (row: number, side: DiffSide, otherLine?: number) => {
          const text = rows.text(row, side);
          const count = countMatches(text, query);
          if (!count) return;
          matches.lines.push({ id: file.path, side, line: rows.line(row, side), otherLine, hash: hashString(text), first: matches.total, count });
          matches.total += count;
        };
        for (let row = 0; row < rows.count; row++) {
          const old = rows.line(row, "deletions");
          const shared = rows.isUnchanged(row);
          if (old && !shared) visit(row, "deletions");
          if (rows.has(row, "additions")) visit(row, "additions", shared ? old : undefined);
          if ((row + 1) % 256 === 0 && performance.now() >= deadline) {
            publish(false);
            await yieldToInput();
            if (signal.aborted) return;
            deadline = performance.now() + SCAN_SLICE_MS;
          }
        }
        if (navigate && !this.revealed && matches.total) publish(false);
      }
      if (offset + BATCH_SIZE < files.length && performance.now() >= deadline) {
        publish(false);
        await yieldToInput();
        if (signal.aborted) return;
        deadline = performance.now() + SCAN_SLICE_MS;
      }
    }
    publish(true);
    if (this.recount) this.update(this.source);
  }

  dispose() {
    clearTimeout(this.refresh);
    this.pending?.abort();
    this.patches.release();
  }
}
