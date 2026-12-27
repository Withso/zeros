import {
  FILE_SEARCH_ENDED_CODE, FILE_SEARCH_LIMIT,
  type FileSearchHit, type FileSearchPage, type FileSearchParams,
} from "./file-search";

/** The first page answers with this many lines, so that something shows at once. */
const FIRST_LINES = 50;
const PAGE_LINES = 500;
const PAGE_TEXT = 100_000;
/** A page answers after this long with whatever there is. */
const WAIT_MS = 400;
const IDLE_MS = 15_000;
const MAX_SEARCHES = 8;

/** Pushes each line in order and resolves when there are no more. `signal` aborts once no more are wanted. */
export type StartFileSearch = (
  request: FileSearchParams, push: (path: string, hit: FileSearchHit) => void, signal: AbortSignal,
) => Promise<void>;

interface Search {
  id: string;
  searcher: string;
  lines: { path: string; hit: FileSearchHit }[];
  matches: number;
  /** Where the answer to each offset ended: a request sent again gets the same lines. */
  answered: Map<number, number>;
  /** Set when no more lines come. */
  over?: { limited?: true; failure?: { error: unknown } };
  abort: AbortController;
  /** Pages that wait, each with how many lines it waits for. */
  waiting: Map<() => void, number>;
  idle?: ReturnType<typeof setTimeout>;
}

/** Turns running searches into pages, for the Local engine and for the cloud worker. */
export class FileSearches {
  private readonly start: StartFileSearch;
  private readonly searches = new Map<string, Search>();

  constructor(start: StartFileSearch) {
    this.start = start;
  }

  async page(params: FileSearchParams): Promise<FileSearchPage> {
    if (params.cursor === undefined) return this.read(this.begin(params), 0);
    const [id = "", offset] = params.cursor.split(":");
    const search = this.searches.get(id), from = Number(offset);
    if (!search || !Number.isInteger(from) || from < 0 || from > search.lines.length) throw ended();
    return this.read(search, from);
  }

  /** Ends every search. */
  dispose(): void {
    for (const search of this.searches.values()) this.end(search);
  }

  private begin(params: FileSearchParams): Search {
    for (const other of this.searches.values()) if (other.searcher === params.searcher) this.end(other);
    const [oldest] = this.searches.values();
    if (oldest && this.searches.size >= MAX_SEARCHES) this.end(oldest);
    // A random id: a cursor from before a restart must not find another search.
    const search: Search = {
      id: crypto.randomUUID(), searcher: params.searcher, lines: [], matches: 0, answered: new Map(),
      abort: new AbortController(), waiting: new Map(),
    };
    this.searches.set(search.id, search);
    const finish = (over: NonNullable<Search["over"]>) => { search.over ??= over; wake(search); };
    const push = (path: string, hit: FileSearchHit) => {
      if (search.over) return;
      // Only what can be shown counts: one line of a minified file can hold more matches than that.
      const left = FILE_SEARCH_LIMIT - search.matches, { ranges } = hit;
      search.lines.push({ path, hit: ranges.length > left ? { ...hit, ranges: ranges.slice(0, left) } : hit });
      search.matches += ranges.length;
      if (ranges.length < left) return wake(search);
      finish({ limited: true });
      search.abort.abort();
    };
    void (async () => this.start(params, push, search.abort.signal))()
      .then(() => finish({}), (error: unknown) => finish({ failure: { error } }));
    return search;
  }

  private async read(search: Search, from: number): Promise<FileSearchPage> {
    clearTimeout(search.idle);
    search.idle = later(() => this.end(search), IDLE_MS);
    const wanted = search.answered.get(from) ?? from + (from === 0 ? FIRST_LINES : PAGE_LINES);
    if (!search.over && search.lines.length < wanted) {
      await new Promise<void>((resolve) => {
        const go = () => { clearTimeout(timer); search.waiting.delete(go); resolve(); };
        const timer = later(go, WAIT_MS);
        search.waiting.set(go, wanted);
      });
    }
    if (!this.searches.has(search.id)) throw ended();

    const files: FileSearchPage["files"] = [];
    let next = from, text = 0;
    for (const { path, hit } of search.lines.slice(from, search.answered.get(from) ?? from + PAGE_LINES)) {
      if (text >= PAGE_TEXT) break;
      const file = files.at(-1);
      if (file?.path === path) file.hits.push(hit); else files.push({ path, hits: [hit] });
      text += hit.text.length;
      next += 1;
    }
    if (next > from) search.answered.set(from, next);
    const { over } = search, last = over && next === search.lines.length;
    if (last && over.failure && next === from) throw over.failure.error;
    if (last && !over.failure) return { files, ...(over.limited ? { limited: true } : {}) };
    return { files, cursor: `${search.id}:${next}` };
  }

  private end(search: Search): void {
    this.searches.delete(search.id);
    clearTimeout(search.idle);
    search.over ??= {};
    search.abort.abort();
    wake(search);
  }
}

const ended = () => Object.assign(new Error("This search has ended. Search again."), { code: FILE_SEARCH_ENDED_CODE });

function wake(search: Search): void {
  for (const [go, lines] of search.waiting) if (search.over || search.lines.length >= lines) go();
}

/** A timer that doesn't keep a Node process alive. */
function later(run: () => void, ms: number): ReturnType<typeof setTimeout> {
  const timer = setTimeout(run, ms);
  (timer as unknown as { unref?(): void }).unref?.();
  return timer;
}
