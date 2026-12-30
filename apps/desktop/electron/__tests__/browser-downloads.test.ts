import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DownloadItem } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DownloadPermission, DownloadView } from "../../shared/browser-downloads";
import { BrowserDownloads, type BrowserDownloadsOptions, type DownloadSource } from "../browser/downloads";

let root: string;
let exports_: string;
let setting: { permission: DownloadPermission; folder: string };
let shown: DownloadView[];
let marked: string[];
let time: number;
let freeBytes: number;
let downloads: BrowserDownloads;
/** Counted by the test in place of real clicks. */
let clicks: number;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "zeros-downloads-"));
  exports_ = join(root, "exports");
  await mkdir(exports_);
  setting = { permission: "ask", folder: exports_ };
  shown = [];
  marked = [];
  time = 1_000_000;
  freeBytes = 1e12;
  clicks = 1;
  downloads = create();
});
afterEach(async () => {
  downloads.dispose();
  await rm(root, { recursive: true, force: true });
});

function create(input: Partial<BrowserDownloadsOptions> = {}) {
  return new BrowserDownloads({
    savingRoot: join(root, "saving"),
    setting: { read: async () => ({ ...setting }) },
    downloadsFolder: () => join(root, "Downloads"),
    mark: async (file) => { marked.push(file); },
    freeBytes: async () => freeBytes,
    now: () => time,
    ...input,
  });
}

function page(input: Partial<DownloadSource> = {}): DownloadSource {
  let seen = 0;
  return {
    key: "zeros-browser-tab-1",
    isNewClick: () => {
      const isNew = clicks !== seen;
      seen = clicks;
      return isNew;
    },
    site: () => "http://localhost:3000",
    title: () => "Quarterly report",
    show: (view) => shown.push(view),
    ...input,
  };
}

/** What Electron hands to `will-download`: it writes nothing after `pause`
 * until `resume`, and says how it went by events. */
class FakeItem extends EventEmitter {
  path = "";
  paused = false;
  cancelled = false;
  received = 0;
  resumable = true;
  constructor(readonly input: { name?: string; url?: string; content?: string; total?: number; manual?: boolean } = {}) {
    super();
  }
  get content() { return this.input.content ?? "report"; }
  getFilename = () => this.input.name ?? "report.csv";
  getURL = () => this.input.url ?? "http://localhost:3000/report.csv";
  getTotalBytes = () => this.input.total ?? this.content.length;
  getReceivedBytes = () => this.received;
  getMimeType = () => "text/csv";
  hasUserGesture = () => true;
  canResume = () => this.resumable;
  setSavePath = (path: string) => { this.path = path; };
  pause = () => { this.paused = true; };
  resume = () => {
    this.paused = false;
    if (!this.input.manual) this.complete();
  };
  cancel = () => {
    if (this.cancelled) return;
    this.cancelled = true;
    this.emit("done", {}, "cancelled");
  };
  load(bytes: number, state = "progressing") {
    writeFileSync(this.path, "x".repeat(Math.min(bytes, 100)));
    this.received = bytes;
    this.emit("updated", {}, state);
  }
  complete() {
    writeFileSync(this.path, this.content);
    this.received = this.content.length;
    this.emit("done", {}, "completed");
  }
}

const start = (item: FakeItem, source: DownloadSource) => downloads.start(item as unknown as DownloadItem, source);
const last = () => shown[shown.length - 1]!;
const until = (state: DownloadView["state"]) => vi.waitFor(() => { expect(last()?.state).toBe(state); return last(); });
const saving = async () => (await Promise.all((await readdir(join(root, "saving")).catch(() => [])).map((run) => readdir(join(root, "saving", run))))).flat();

describe("Ask every time", () => {
  it("saves nothing before the answer, then saves to the folder and says where", async () => {
    const outcome = start(new FakeItem(), page());
    const asked = await until("ask");
    expect(asked).toMatchObject({ fileName: "report.csv", count: 1, site: "http://localhost:3000" });
    expect(await readdir(exports_)).toEqual([]);
    expect(downloads.answer(asked.id, true, 1)).toBe(true);
    expect(await until("done")).toMatchObject({ id: asked.id, fileName: "report.csv", count: 1, folder: "exports", receivedBytes: 6 });
    expect(await readFile(join(exports_, "report.csv"), "utf8")).toBe("report");
    expect(await outcome).toMatchObject({ state: "saved", savedTo: join(exports_, "report.csv"), kept: null });
    expect(downloads.savedPath(asked.id)).toBe(join(exports_, "report.csv"));
    expect(marked).toHaveLength(1);
    expect(await saving()).toEqual([]);
  });

  it("saves nothing after no, and the page can't ask again before the next click", async () => {
    const source = page();
    const item = new FakeItem();
    const outcome = start(item, source);
    downloads.answer((await until("ask")).id, false);
    expect(last().state).toBe("gone");
    expect(await outcome).toEqual({ state: "denied", name: "report.csv" });
    expect(item.cancelled).toBe(true);
    const count = shown.length;
    expect(await start(new FakeItem(), source)).toMatchObject({ state: "denied" });
    expect(shown).toHaveLength(count);
    clicks += 1;
    void start(new FakeItem(), source);
    await until("ask");
    expect(await readdir(exports_)).toEqual([]);
  });

  it("asks again for each click, also for the same page and file", async () => {
    const source = page();
    void start(new FakeItem(), source);
    const first = await until("ask");
    downloads.answer(first.id, true);
    await until("done");
    clicks += 1;
    void start(new FakeItem(), source);
    const second = await until("ask");
    expect(second.id).not.toBe(first.id);
  });

  it("asks once for the files of one click, and again when one more came", async () => {
    const source = page();
    void start(new FakeItem({ name: "a.csv" }), source);
    void start(new FakeItem({ name: "b.csv" }), source);
    await vi.waitFor(() => expect(last()).toMatchObject({ state: "ask", count: 2, fileName: "a.csv" }));
    expect(new Set(shown.map(({ id }) => id)).size).toBe(1);
    void start(new FakeItem({ name: "c.csv" }), source);
    await vi.waitFor(() => expect(last().count).toBe(3));
    // The answer to "2 files?" isn't one to three.
    expect(downloads.answer(last().id, true, 2)).toBe(false);
    expect(last()).toMatchObject({ state: "ask", count: 3 });
    expect(await readdir(exports_)).toEqual([]);
    expect(downloads.answer(last().id, true, 3)).toBe(true);
    expect(await until("done")).toMatchObject({ count: 3 });
    expect((await readdir(exports_)).sort()).toEqual(["a.csv", "b.csv", "c.csv"]);
  });

  it("asks again for a file that a page starts after the answer", async () => {
    const source = page();
    void start(new FakeItem({ name: "a.csv", manual: true }), source);
    const first = await until("ask");
    downloads.answer(first.id, true);
    await until("progress");
    void start(new FakeItem({ name: "b.csv" }), source);
    const second = await until("ask");
    expect(second).toMatchObject({ count: 1, fileName: "b.csv" });
    expect(second.id).not.toBe(first.id);
  });

  it("takes ten files for one click and says once that the rest stopped", async () => {
    const source = page();
    const outcomes = Array.from({ length: 30 }, (_, index) => start(new FakeItem({ name: `${index}.csv` }), source));
    await until("limit");
    expect(await Promise.all(outcomes.slice(10))).toEqual(Array(20).fill(expect.objectContaining({ state: "limit" })));
    expect(shown.filter(({ state }) => state === "limit")).toHaveLength(1);
    const asked = shown.filter(({ state }) => state === "ask").at(-1)!;
    expect(asked.count).toBe(10);
    downloads.answer(asked.id, true, 10);
    await until("done");
    expect(await readdir(exports_)).toHaveLength(10);
  });

  it("uses the folder that is set when Download is pressed", async () => {
    void start(new FakeItem(), page());
    const asked = await until("ask");
    setting.folder = join(root, "later");
    await mkdir(setting.folder);
    downloads.answer(asked.id, true);
    expect(await until("done")).toMatchObject({ folder: "later" });
    expect(await readdir(setting.folder)).toEqual(["report.csv"]);
  });

  it("goes on when Chromium stopped the file while the question was open", async () => {
    const item = new FakeItem();
    void start(item, page());
    const asked = await until("ask");
    item.load(3, "interrupted");
    downloads.answer(asked.id, true);
    await until("done");
    expect(await readFile(join(exports_, "report.csv"), "utf8")).toBe("report");
  });

  it("keeps at most ten open questions of a page", async () => {
    const source = page();
    const outcomes = [];
    for (let index = 0; index < 12; index += 1) {
      clicks += 1;
      outcomes.push(start(new FakeItem({ name: `${index}.csv` }), source));
      await vi.waitFor(() => expect(last()).toMatchObject({ state: "ask", fileName: `${index}.csv` }));
    }
    expect(await outcomes[0]).toMatchObject({ state: "denied" });
    expect(await outcomes[1]).toMatchObject({ state: "denied" });
    expect(downloads.views()).toHaveLength(10);
  });
});

describe("when the person sends the page elsewhere", () => {
  it("drops what it still asks, not what loads, nor what another page asks", async () => {
    const source = page(), other = page({ key: "zeros-browser-tab-2" });
    const loading = new FakeItem({ name: "loads.zip", manual: true });
    const loaded = start(loading, source);
    downloads.answer((await until("ask")).id, true);
    await until("progress");
    clicks += 1;
    const asked = start(new FakeItem({ name: "old.csv" }), source);
    void start(new FakeItem({ name: "other.csv" }), other);
    await vi.waitFor(() => expect(last()).toMatchObject({ state: "ask", fileName: "other.csv" }));
    downloads.dropQuestions(source);
    expect(await asked).toMatchObject({ state: "denied", name: "old.csv" });
    expect(downloads.views().map(({ view }) => [view.state, view.fileName])).toEqual([["progress", "loads.zip"], ["ask", "other.csv"]]);
    loading.complete();
    expect(await loaded).toMatchObject({ state: "saved" });
    // Nobody said no: the page that comes next may ask.
    void start(new FakeItem({ name: "next.csv" }), source);
    await vi.waitFor(() => expect(last()).toMatchObject({ state: "ask", fileName: "next.csv" }));
  });

  it("asks for a page's file as often as the page comes anew, and never again after a no", async () => {
    const source = page();
    for (let at = 0; at < 25; at++) {
      void start(new FakeItem({ name: `auto-${at}.csv` }), source);
      await vi.waitFor(() => expect(last()).toMatchObject({ state: "ask", fileName: `auto-${at}.csv` }));
      expect(downloads.views()).toHaveLength(1);
      if (at < 24) downloads.dropQuestions(source);
    }
    downloads.answer(last().id, false);
    const cards = shown.length;
    downloads.dropQuestions(source);
    expect(await start(new FakeItem({ name: "auto.csv" }), source)).toMatchObject({ state: "denied" });
    expect(shown).toHaveLength(cards);
  });

  it("doesn't ask for a file any more that was only about to ask, and saves it when nothing has to be asked", async () => {
    const source = page();
    const late = start(new FakeItem(), source);
    downloads.dropQuestions(source);
    expect(await late).toMatchObject({ state: "denied" });
    expect(shown).toEqual([]);
    setting.permission = "always";
    const saved = start(new FakeItem(), source);
    downloads.dropQuestions(source);
    expect(await saved).toMatchObject({ state: "saved" });
  });
});

describe("Always allow", () => {
  beforeEach(() => { setting.permission = "always"; });

  it("saves at once and keeps one card for the files of a click", async () => {
    const source = page();
    void start(new FakeItem({ name: "a.csv" }), source);
    expect(await until("done")).toMatchObject({ count: 1, fileName: "a.csv" });
    void start(new FakeItem({ name: "b.csv" }), source);
    await vi.waitFor(() => expect(last()).toMatchObject({ state: "done", count: 2 }));
    expect(shown.some(({ state }) => state === "ask")).toBe(false);
    expect(new Set(shown.map(({ id }) => id)).size).toBe(1);
    clicks += 1;
    void start(new FakeItem({ name: "c.csv" }), source);
    await vi.waitFor(() => expect(last()).toMatchObject({ state: "done", count: 1, fileName: "c.csv" }));
    expect(new Set(shown.map(({ id }) => id)).size).toBe(2);
  });

  it("takes no more than ten files without another click", async () => {
    const source = page();
    const outcomes = await Promise.all(Array.from({ length: 30 }, () => start(new FakeItem(), source)));
    expect(outcomes.filter(({ state }) => state === "saved")).toHaveLength(10);
    expect(await readdir(exports_)).toHaveLength(10);
  });
});

describe("Never allow", () => {
  it("saves nothing and says so once for a click", async () => {
    setting.permission = "never";
    const source = page();
    const items = [new FakeItem(), new FakeItem()];
    expect(await Promise.all(items.map((item) => start(item, source)))).toEqual([
      { state: "off", name: "report.csv" },
      { state: "off", name: "report.csv" },
    ]);
    expect(items.every(({ cancelled }) => cancelled)).toBe(true);
    expect(shown.map(({ state }) => state)).toEqual(["off"]);
    expect(await readdir(exports_)).toEqual([]);
    clicks += 1;
    await start(new FakeItem(), source);
    expect(shown.map(({ state }) => state)).toEqual(["off", "off"]);
    expect(shown[1]!.id).toBe(shown[0]!.id);
  });

  it("ends the open questions when it is chosen", async () => {
    const outcome = start(new FakeItem(), page());
    await until("ask");
    downloads.refuseAll();
    expect(last().state).toBe("gone");
    expect(await outcome).toMatchObject({ state: "off" });
  });
});

describe("another choice in Settings", () => {
  it("starts afresh for a page the person had said no to", async () => {
    const source = page();
    void start(new FakeItem(), source);
    downloads.answer((await until("ask")).id, false);
    expect(await start(new FakeItem(), source)).toMatchObject({ state: "denied" });
    setting.permission = "always";
    downloads.startAfresh();
    expect(await start(new FakeItem(), source)).toMatchObject({ state: "saved" });
    setting.permission = "never";
    downloads.startAfresh();
    expect(await start(new FakeItem(), source)).toMatchObject({ state: "off" });
    expect(last().state).toBe("off");
  });

  it("leaves an open question, whose no still counts", async () => {
    const source = page();
    void start(new FakeItem(), source);
    const { id } = await until("ask");
    setting.permission = "always";
    downloads.startAfresh();
    downloads.answer(id, false);
    expect(await start(new FakeItem(), source)).toMatchObject({ state: "denied" });
  });
});

describe("a file that can't be saved", () => {
  it("is saved nowhere else when the folder is gone", async () => {
    setting.folder = join(root, "gone");
    void start(new FakeItem(), page());
    downloads.answer((await until("ask")).id, true);
    expect(await until("failed")).toMatchObject({ failure: "not-saved", folder: "gone", fileName: "report.csv" });
    expect(await readdir(root)).not.toContain("gone");
    expect(await readdir(root)).not.toContain("Downloads");
    expect(await saving()).toEqual([]);
  });

  it("makes the Mac's own Downloads folder when that is missing", async () => {
    setting.folder = join(root, "Downloads");
    void start(new FakeItem(), page());
    downloads.answer((await until("ask")).id, true);
    await until("done");
    expect(await readdir(setting.folder)).toEqual(["report.csv"]);
  });

  it("says so at once when the disk is full, and leaves no part behind", async () => {
    setting.permission = "always";
    const item = new FakeItem({ manual: true, total: 5_000_000 });
    void start(item, page());
    await vi.waitFor(() => expect(item.paused).toBe(false));
    freeBytes = 0;
    item.load(200, "interrupted");
    expect(await until("failed")).toMatchObject({ failure: "not-saved" });
    expect(item.cancelled).toBe(true);
    await vi.waitFor(async () => expect(await saving()).toEqual([]));
  });

  it("says that the download stopped when the connection is lost", async () => {
    setting.permission = "always";
    const item = new FakeItem({ manual: true, total: 5_000_000 });
    const outcome = start(item, page());
    await vi.waitFor(() => expect(item.paused).toBe(false));
    item.load(200, "interrupted");
    expect(await until("failed")).toMatchObject({ failure: "interrupted" });
    expect(await outcome).toMatchObject({ state: "failed", failure: "interrupted", kept: null });
  });

  it("tells saved and failed files of one question apart", async () => {
    const source = page();
    const broken = new FakeItem({ name: "b.csv", manual: true });
    void start(new FakeItem({ name: "a.csv" }), source);
    void start(broken, source);
    await vi.waitFor(() => expect(last()?.count).toBe(2));
    downloads.answer(last().id, true, 2);
    await vi.waitFor(() => expect(broken.paused).toBe(false));
    broken.load(1, "interrupted");
    const failed = await until("failed");
    const done = shown.at(-2)!;
    expect(done).toMatchObject({ state: "done", count: 1, fileName: "a.csv" });
    expect(failed).toMatchObject({ count: 1, fileName: "b.csv", failure: "interrupted" });
    expect(failed.id).not.toBe(done.id);
  });
});

describe("before the setting is read", () => {
  it.each(["always", "ask"] as const)("Stop also ends what the page just started (%s)", async (permission) => {
    let read = () => {};
    const wait = new Promise<void>((done) => { read = done; });
    downloads.dispose();
    downloads = create({ setting: { read: async () => { await wait; return { permission, folder: exports_ }; } } });
    const source = page();
    const outcome = start(new FakeItem(), source);
    expect(downloads.sources()).toEqual([source]);
    downloads.stopAll(source);
    expect(await outcome).toMatchObject({ state: "stopped" });
    expect(downloads.sources()).toEqual([]);
    read();
    await new Promise((done) => setTimeout(done, 20));
    expect(shown).toEqual([]);
    expect(await readdir(exports_)).toEqual([]);
  });
});

describe("a slow folder", () => {
  it("shows at once that Download was pressed", async () => {
    void start(new FakeItem({ manual: true }), page());
    downloads.answer((await until("ask")).id, true, 1);
    expect(last().state).toBe("progress");
  });

  it("counts as one that can't be used when it doesn't answer", async () => {
    downloads.dispose();
    downloads = create({ usable: () => new Promise(() => undefined), folderWaitMs: 20 });
    void start(new FakeItem(), page());
    downloads.answer((await until("ask")).id, true, 1);
    expect(await until("failed")).toMatchObject({ failure: "not-saved" });
  });

  it("can be stopped while the file is copied to it, and keeps nothing", async () => {
    setting.permission = "always";
    let finish = () => {};
    const written = join(exports_, "report.csv");
    const place = vi.fn(async () => {
      await new Promise<void>((done) => { finish = done; });
      // A disk that is done all the same.
      await writeFile(written, "report");
      return written;
    });
    downloads.dispose();
    downloads = create({ place });
    const outcome = start(new FakeItem(), page());
    await vi.waitFor(() => expect(place).toHaveBeenCalled());
    const { id } = await until("progress");
    expect(downloads.stop(id)).toBe(true);
    expect(last()).toMatchObject({ id, state: "gone" });
    expect(await outcome).toMatchObject({ state: "stopped" });
    expect((place.mock.calls as unknown as [{ signal: AbortSignal }][])[0]![0].signal.aborted).toBe(true);
    finish();
    await vi.waitFor(() => expect(access(written)).rejects.toThrow());
    expect(shown.some(({ state }) => state === "done" || state === "failed")).toBe(false);
  });
});

describe("while it loads", () => {
  it("shows how far it is, once a second, and Stop ends it without a word", async () => {
    setting.permission = "always";
    const item = new FakeItem({ manual: true, total: 1_000 });
    const outcome = start(item, page());
    const card = await until("progress");
    item.load(10);
    expect(shown.filter(({ state }) => state === "progress")).toHaveLength(1);
    time += 1_000;
    item.load(500);
    expect(last()).toMatchObject({ state: "progress", receivedBytes: 500, totalBytes: 1_000 });
    expect(downloads.stop(card.id)).toBe(true);
    expect(last()).toMatchObject({ id: card.id, state: "gone" });
    expect(await outcome).toMatchObject({ state: "stopped" });
    expect(await readdir(exports_)).toEqual([]);
    await vi.waitFor(async () => expect(await saving()).toEqual([]));
  });

  it("goes on after the tab closed, whose open question counts as no", async () => {
    const source = page();
    const item = new FakeItem({ name: "slow.zip", manual: true });
    void start(item, source);
    downloads.answer((await until("ask")).id, true);
    await until("progress");
    clicks += 1;
    const asked = start(new FakeItem(), source);
    await until("ask");
    downloads.leave(source, { stopLoading: false });
    expect(await asked).toMatchObject({ state: "denied" });
    item.complete();
    expect(await until("done")).toMatchObject({ fileName: "slow.zip" });
    expect(await readdir(exports_)).toEqual(["slow.zip"]);
    // A page that is gone starts nothing more.
    expect(await start(new FakeItem(), source)).toMatchObject({ state: "stopped" });
  });

  it("ends with the page when that is asked for", async () => {
    setting.permission = "always";
    const source = page();
    const item = new FakeItem({ manual: true });
    const outcome = start(item, source);
    await until("progress");
    downloads.leave(source, { stopLoading: true });
    expect(await outcome).toMatchObject({ state: "stopped" });
    expect(item.cancelled).toBe(true);
  });

  it("ends with the app and leaves nothing behind", async () => {
    setting.permission = "always";
    const item = new FakeItem({ manual: true });
    void start(item, page());
    await until("progress");
    item.load(3);
    downloads.dispose();
    expect(item.cancelled).toBe(true);
    expect(await saving()).toEqual([]);
    expect(await readdir(exports_)).toEqual([]);
  });

  it("removes what a crash left at the next start", async () => {
    await mkdir(join(root, "saving", "crashed"), { recursive: true });
    await writeFile(join(root, "saving", "crashed", "part"), "half");
    create();
    await vi.waitFor(async () => expect(await readdir(join(root, "saving"))).not.toContain("crashed"));
  });

  it("shows a new window what is open and loading", async () => {
    const source = page();
    void start(new FakeItem({ manual: true }), source);
    const asked = await until("ask");
    expect(downloads.views()).toEqual([{ source, view: expect.objectContaining({ id: asked.id, state: "ask" }) }]);
    downloads.answer(asked.id, true);
    await until("progress");
    expect(downloads.views()).toEqual([{ source, view: expect.objectContaining({ id: asked.id, state: "progress" }) }]);
  });
});

describe("the name", () => {
  it.each([
    ["blob:http://localhost:3000/3f0e4b6a-7a5e-4c0e-9d5e-0a8f6f0f1c11", "3f0e4b6a-7a5e-4c0e-9d5e-0a8f6f0f1c11.csv"],
    ["data:text/csv,a", "download.csv"],
  ])("is the page's title when the page gave none (%s)", async (url, name) => {
    void start(new FakeItem({ url, name }), page());
    expect(await until("ask")).toMatchObject({ fileName: "Quarterly report.csv" });
  });

  it("stays the page's own, and a title without words is no name", async () => {
    void start(new FakeItem({ url: "blob:http://localhost:3000/3f0e4b6a-7a5e-4c0e-9d5e-0a8f6f0f1c11", name: "Q3.csv" }), page());
    expect(await until("ask")).toMatchObject({ fileName: "Q3.csv" });
    clicks += 1;
    shown = [];
    void start(new FakeItem({ url: "data:text/csv,a", name: "download.csv" }), page({ key: "b", title: () => "../" }));
    expect((await until("ask")).fileName).toMatch(/^[^./]*\.csv$/);
  });
});

describe("the agent's pages", () => {
  const agent = () => page({
    key: "browser_a",
    limits: { bytes: 1_000, ms: 60 },
    keep: (name) => join(root, `private-${name}`),
  });

  it("keep a copy for the agent beside the person's file", async () => {
    setting.permission = "always";
    const outcome = await start(new FakeItem(), agent());
    expect(outcome).toMatchObject({ state: "saved", savedTo: join(exports_, "report.csv"), kept: join(root, "private-report.csv"), bytes: 6 });
    expect(await readFile(join(root, "private-report.csv"), "utf8")).toBe("report");
    // The mark for files from the internet is on both.
    expect(marked).toHaveLength(2);
  });

  it("still reach the agent when the person's folder is gone", async () => {
    setting = { permission: "always", folder: join(root, "gone") };
    const outcome = await start(new FakeItem(), agent());
    expect(outcome).toMatchObject({ state: "failed", failure: "not-saved", kept: join(root, "private-report.csv") });
    expect(await readFile(join(root, "private-report.csv"), "utf8")).toBe("report");
    expect(last()).toMatchObject({ state: "failed", failure: "not-saved", folder: "gone" });
  });

  it("take no file over the limit, whether the site says so or not", async () => {
    expect(await start(new FakeItem({ total: 2_000 }), agent())).toMatchObject({ state: "failed", failure: "too-large" });
    expect(shown.map(({ state }) => state)).toEqual(["failed"]);
    setting.permission = "always";
    const quiet = new FakeItem({ total: 0, manual: true });
    const outcome = start(quiet, agent());
    await vi.waitFor(() => expect(quiet.paused).toBe(false));
    quiet.load(2_000);
    expect(await outcome).toMatchObject({ state: "failed", failure: "too-large" });
  });

  it("stop after the time limit, and at once when the connection is lost", async () => {
    setting.permission = "always";
    expect(await start(new FakeItem({ manual: true }), agent())).toMatchObject({ state: "failed", failure: "timed-out" });
    const lost = new FakeItem({ manual: true });
    const source = { ...agent(), limits: { bytes: 1_000, ms: 300_000 } };
    const outcome = start(lost, source);
    await vi.waitFor(() => expect(lost.paused).toBe(false));
    lost.load(2, "interrupted");
    expect(await outcome).toMatchObject({ state: "failed", failure: "interrupted" });
  });
});
