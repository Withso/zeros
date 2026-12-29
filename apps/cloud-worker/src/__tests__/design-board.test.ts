import { randomUUID, createHash } from "node:crypto";
import { expect, it } from "vitest";
import { DesignRequestSchema, type BoardAction } from "@zeros/protocol/cloud-design";
import { DesignBoardStore } from "@zeros/design-runtime/board";
import { DesignSourceConflict } from "@zeros/design-runtime/source-store";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const page = { id: "home", folder: "page", title: "Home", frames: ["first", "second"] };
const frame = (id: string) => ({ source: "page/" + id + ".html", kind: "html", title: id, x: 1, y: 1, width: 300, height: 200 });
const file = "Design/meta/canvas.json";
const markup = '<main data-oid="root"><div data-oid="group"><span data-oid="child">Text</span></div></main>';
const frameAction = { kind: "create", x: 1, y: 2, width: 100, height: 120, tool: "frame" } as const;

function fixture() {
  const store = new DesignBoardStore();
  const files = new Map([
    ["Design/meta/design.toml", 'format = "zeros-design"\nversion = 3\nid = "design_test"\ncanvas = "canvas.json"\n'],
    [file, JSON.stringify({ version: 2, pages: [page], frames: { first: frame("first"), second: frame("second") }, extra: "retained" })],
    ["Design/page/first.html", markup], ["Design/page/second.html", '<main data-oid="target"></main>'],
  ]);
  const host = {
    fail: "",
    read: async (path: string) => files.get(path)!,
    replace: async (path: string, before: string, after: string) => {
      if (host.fail === path || files.get(path) !== before) return false;
      files.set(path, after);
      return true;
    },
    create: async (path: string, content: string) => !files.has(path) && !!files.set(path, content),
    remove: async (path: string, content: string) => files.get(path) === content && files.delete(path),
  };
  const params = { workspaceId: randomUUID(), repository: "owner/repo", directory: "Design", directoryId: "design_test", pageId: "home" };
  const revision = () => hash(files.get(file)!);
  const apply = (action: BoardAction, expected = revision()) => {
    const req = DesignRequestSchema.parse({ type: "WORKSPACE_REQUEST", id: randomUUID(), op: "design.canvas.apply",
      params: { ...params, revision: expected, action } });
    if (req.op !== "design.canvas.apply") throw Error();
    return store.board(host, req, () => true);
  };
  const read = (frameId: string) => store.run(host, { type: "WORKSPACE_REQUEST", op: "design.source.read",
    id: randomUUID(), params: { ...params, frameId } }, () => true);
  return { files, host, apply, read, revision };
}

it("creates a registered frame and reverses the source and metadata as one step", async () => {
  const { apply, files } = fixture();
  const original = new Map(files);
  const inserted = await apply(frameAction);
  const canvas = JSON.parse(files.get(file)!);
  expect(canvas.extra).toBe("retained");
  const path = "Design/" + canvas.frames[inserted.frameId!].source;
  expect(files.get(path)).toContain("data-zeros-frame-root");
  const undo = await apply({ kind: "restore", token: inserted.restore });
  expect(files).toEqual(original);
  await apply({ kind: "restore", token: undo.restore });
  files.set(path, "edited");
  await expect(apply({ kind: "restore", token: inserted.restore })).rejects.toBeInstanceOf(DesignSourceConflict);
  expect(files.get(path)).toBe("edited");
});

it("rejects stale and concurrent canvas writes and rolls back failed registration", async () => {
  const { host, files, apply } = fixture();
  const original = new Map(files);
  host.fail = file;
  await expect(apply(frameAction)).rejects.toThrow();
  expect(files).toEqual(original);
  host.fail = "";
  const result = await Promise.allSettled([apply(frameAction), apply(frameAction)]);
  expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect(files.size).toBe(original.size + 1);
});

it("edits and removes notes without rewriting other page data", async () => {
  const { apply, files } = fixture();
  const item = { id: "note1", kind: "note", text: "Check spacing", x: 3, y: 4, width: 220, height: 150 } as const;
  await apply({ kind: "put", item, create: true });
  expect(JSON.parse(files.get(file)!).pages[0].items).toEqual([item]);
  await apply({ kind: "put", item: { ...item, text: "Done" }, create: false });
  await apply({ kind: "remove", id: item.id });
  expect(JSON.parse(files.get(file)!).pages[0].items ?? []).toEqual([]);
});

it("moves a subtree across files, checks both originals and reverses the pair", async () => {
  const { apply, files, read, host } = fixture();
  const original = new Map(files);
  const action = { kind: "move", from: "first", to: "second", ids: ["group"], parent: "target",
    sourceRevision: (await read("first")).revision, destinationRevision: (await read("second")).revision } as const;
  const move = () => apply({ ...action, ids: [...action.ids] });
  host.fail = "Design/page/first.html";
  await expect(move()).rejects.toThrow();
  expect(files).toEqual(original);
  host.fail = "";
  const result = await move();
  expect(files.get("Design/page/second.html")).toContain("Text");
  expect(files.get("Design/page/first.html")).not.toContain("Text");
  await apply({ kind: "restore", token: result.restore });
  expect(files).toEqual(original);
  files.set("Design/page/first.html", markup + " ");
  await expect(move()).rejects.toBeInstanceOf(DesignSourceConflict);
});

it("inserts a reference to a uniquely registered component and rejects reserved names", async () => {
  const { files, apply, read } = fixture();
  const canvas = JSON.parse(files.get(file)!);
  const insert = async () => apply({ kind: "link", from: "first", to: "second", parent: "target",
    destinationRevision: (await read("second")).revision });
  canvas.frames.first.component = "variant";
  files.set(file, JSON.stringify(canvas));
  await expect(insert()).rejects.toThrow();
  canvas.frames.first.component = "price-chip";
  files.set(file, JSON.stringify(canvas));
  const result = await insert();
  expect(files.get("Design/page/second.html")).toContain("<zd-price-chip ");
  expect(files.get("Design/page/second.html")).not.toContain("Child");
  await apply({ kind: "restore", token: result.restore });
  expect(files.get("Design/page/second.html")).toBe('<main data-oid="target"></main>');
});

it("retains an instance's declared link and overrides when moving it to an ordinary frame", async () => {
  const { files, apply, read } = fixture();
  const canvas = JSON.parse(files.get(file)!);
  canvas.pages[0].frames.push("chip");
  canvas.frames.chip = { ...frame("chip"), component: "price-chip" };
  files.set(file, JSON.stringify(canvas));
  files.set("Design/page/chip.html", '<main data-oid="chip">Price</main>');
  const source = '<main data-oid="root"><zd-price-chip data-oid="instance" amount="42"></zd-price-chip></main>';
  files.set("Design/page/first.html", source);
  const result = await apply({ kind: "move", ids: ["instance"], from: "first", to: "second", parent: "target",
    sourceRevision: (await read("first")).revision, destinationRevision: (await read("second")).revision });
  expect(files.get("Design/page/second.html")).toContain('<zd-price-chip data-oid="instance" amount="42">');
  await apply({ kind: "restore", token: result.restore });
  expect(files.get("Design/page/first.html")).toBe(source);
});

it("creates the same transparent, escaped text document and text metadata as Local", async () => {
  const { apply, files, read } = fixture();
  const inserted = await apply({ ...frameAction, tool: "text", text: "<Title>" });
  const frame = JSON.parse(files.get(file)!).frames[inserted.frameId!];
  expect(frame.kind).toBe("text");
  const { source } = await read(inserted.frameId!);
  expect(source).toContain('href="../tokens.css"');
  expect(source).toContain("background: transparent");
  expect(source).toContain("&lt;Title&gt;");
});

it("saves a picked part into the frame template, checks HTML again and undoes the capture", async () => {
  const { apply, files, read } = fixture();
  const original = new Map(files);
  await expect(apply({ ...frameAction, fragment: '<script>alert(1)</script>' })).rejects.toThrow();
  expect(files).toEqual(original);
  const created = await apply({ ...frameAction, fragment: "<article>Captured card</article>" });
  expect((await read(created.frameId!)).source).toMatch(/<article [^>]*data-oid="[^"]+">Captured card/);
  await apply({ kind: "restore", token: created.restore });
  expect(files).toEqual(original);
});

it("keeps all 100 small steps reversible without charging already consumed tokens twice", async () => {
  const { files, apply } = fixture();
  const original = new Map(files), undo: string[] = [], redo: string[] = [];
  for (let i = 0; i < 100; i++) {
    const result = await apply({ kind: "put", create: !i, item: {
      id: "memo", kind: "note", x: 0, y: 0, width: 200, height: 160, text: "revision " + i,
    } });
    undo.push(result.restore);
  }
  const latest = new Map(files);
  for (const token of undo.reverse()) redo.push((await apply({ kind: "restore", token })).restore);
  expect(files).toEqual(original);
  for (const token of redo.reverse()) await apply({ kind: "restore", token });
  expect(files).toEqual(latest);
});

it("checks all frame IDs before saving group geometry or stacking and undoes the group once", async () => {
  const { apply, files, revision } = fixture();
  const initial = new Map(files), version = revision();
  await expect(apply({ kind: "frames", changes: [{ id: "first", x: 2 }, { id: "missing", x: 1 }] })).rejects.toThrow();
  expect(files).toEqual(initial);
  const edit = await apply({ kind: "frames", changes: [{ id: "first", title: "First", width: 177, x: -50 },
    { id: "second", y: 52 }] });
  const canvas = () => JSON.parse(files.get(file)!);
  expect(canvas().frames.first).toMatchObject({ width: 177, x: -50, title: "First" });
  expect(canvas().frames.second.y).toBe(52);
  await expect(apply({ kind: "frames", changes: [{ id: "first", y: 2 }] }, version)).rejects.toThrow();
  const front = await apply({ kind: "frames", operation: "front", changes: [{ id: "first" }] });
  expect(canvas().frames.first.z).toBeGreaterThan(canvas().frames.second.z);
  await apply({ kind: "restore", token: front.restore });
  await apply({ kind: "restore", token: edit.restore });
  expect(files).toEqual(initial);
});

it("numbers frame copies across a selection without changing their source", async () => {
  const { apply, files } = fixture();
  const one = await apply({ kind: "frames", operation: "duplicate", changes: [{ id: "first" }] });
  const batch = await apply({ kind: "frames", operation: "duplicate", changes: [{ id: one.frameId! }, { id: "first" }] });
  const { frames } = JSON.parse(files.get(file)!);
  const copies = [one.frameId!, ...batch.frameIds!].map(id => frames[id]);
  expect(copies.map(copy => copy.title)).toEqual(["first copy", "first copy 2", "first copy 3"]);
  for (const copy of copies) expect(files.get("Design/" + copy.source)).toBe(markup);
});

it("duplicates from registered HTML, preserves original source on removal and rejects unsafe page operations", async () => {
  const { apply, files } = fixture();
  const canvas = () => JSON.parse(files.get(file)!);
  const copy = await apply({ kind: "frames", operation: "duplicate", changes: [{ id: "first", x: 80, y: 90 }] });
  const frame = canvas().frames[copy.frameId!];
  expect(frame.x).toBe(80);
  expect(files.get("Design/" + frame.source)).toBe(markup);
  await apply({ kind: "frames", operation: "remove", changes: [{ id: "first" }] });
  expect(canvas().frames.first).toBeUndefined();
  expect(files.get("Design/page/first.html")).toBe(markup);
  await expect(apply({ kind: "page", operation: "remove" })).rejects.toThrow();
  await apply({ kind: "page", operation: "rename", title: "Renamed" });
  const created = await apply({ kind: "page", operation: "add", title: "Extras" });
  expect(canvas().pages.map((p: { title: string }) => p.title)).toEqual(["Renamed", "Extras"]);
  expect(canvas().pages[1].id).toBe(created.pageId);
  await apply({ kind: "restore", token: created.restore });
  expect(canvas().pages).toHaveLength(1);
});

it("creates a directory, edits theme sources by revision and restores the original registration without losing files", async () => {
  const { host, files } = fixture();
  const store = new DesignBoardStore();
  const run = (action: import("@zeros/protocol/cloud-design").DesignLibraryAction) =>
    store.library({ ...host, reserve: async name => name === "Fresh" }, action, () => true);
  const target = await run({ kind: "new", directory: "Fresh" });
  const marker = files.get("Fresh/meta/design.toml");
  const styles = (await run({ ...target, kind: "styles" })).styles!;
  const css = ":root { --a: #abc }";
  const saved = await run({ ...target, kind: "saveStyles", expected: styles.version, css, themes: [{ id: "night", label: "Night" }] });
  expect((await run({ ...saved, kind: "styles" })).styles).toMatchObject({ css, themes: [{ id: "night", label: "Night" }] });
  await expect(run({ ...saved, kind: "saveStyles", expected: styles.version, css: "" })).rejects.toThrow();
  await expect(run({ ...target, kind: "unregister" })).rejects.toThrow();
  await run({ ...saved, kind: "unregister" });
  expect(files.has("Fresh/meta/design.toml")).toBe(false);
  expect(files.get("Fresh/tokens.css")).toBe(css);
  expect(await run({ kind: "register", directory: "Fresh" })).toEqual(saved);
  expect(files.get("Fresh/meta/design.toml")).toBe(marker);
});
