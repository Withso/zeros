import { createHash, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { DesignRequestSchema, DesignReplySchema } from "@zeros/protocol/cloud-design";
import { DesignSourceConflict } from "@zeros/design-runtime/source-store";
import { DesignLayerStore } from "@zeros/design-runtime/layer-document";

const canvas = JSON.stringify({ version: 2, pages: [{ id: "page", folder: "page", title: "Page", frames: ["home"] }],
  frames: { home: { kind: "html", source: "page/home.html", title: "Home", x: 0, y: 0, width: 375, height: 812 } } });
const params = { workspaceId: randomUUID(), repository: "owner/repo", directory: "Design", directoryId: "design_test",
  frameId: "home", revision: createHash("sha256").update(canvas).digest("hex") };
const base = { type: "WORKSPACE_REQUEST", id: randomUUID() } as const;
const read = { ...base, op: "design.layers.read", params } as const;
const html = '<main data-oid="root"><h1 style="margin: 4px">Hello</h1><span>Other</span></main>';
function fixture(initial = html) {
  let source = initial, layout = canvas;
  const host = {
    read: async (path: string) => {
      if (path === "Design/meta/design.toml") return 'format = "zeros-design"\nversion = 3\nid = "design_test"\ncanvas = "canvas.json"\n';
      if (path === "Design/meta/canvas.json") return layout;
      if (path === "Design/page/home.html") return source;
      throw Error("Unexpected path");
    },
    replace: vi.fn(async (_path: string, expected: string, next: string) => {
      if (expected !== source) return false;
      source = next;
      return true;
    }),
  };
  const store = new DesignLayerStore();
  return {
    read: () => store.layers(host, read, () => true),
    edit: (expectedRevision: string, nodeId: string, patch: unknown) =>
      store.layers(host, { ...base, op: "design.layers.apply", params: { ...params, layout: true, tools: true, expectedRevision, nodeId,
        patch: patch as import("@zeros/protocol/cloud-design").DesignLayerPatch } }, () => true),
    apply: (expectedRevision: string, nodeId: string, live = () => true) =>
      store.layers(host, { ...base, op: "design.layers.apply", params: { ...params, expectedRevision, nodeId,
        patch: { text: "Buy <now> & save", styles: { color: "#123456", "font-size": "24px" } } } }, live),
    replace: host.replace, source: () => source, change: () => { source += " "; }, move: () => { layout += " "; },
  };
}

it("reads a nested projection and saves one checked edit without replacing untouched HTML", async () => {
  const f = fixture();
  const result = await f.read();
  expect(DesignRequestSchema.safeParse(read).success).toBe(true);
  expect(DesignReplySchema.safeParse({ type: "WORKSPACE_RESPONSE", requestId: base.id, result }).success).toBe(true);
  expect(result.layers[0]).toMatchObject({ id: "root", depth: 0 });
  expect(result.layers[0]?.text).toBeUndefined();
  const title = result.layers[1]!;
  expect(title).toMatchObject({ depth: 1, text: "Hello" });
  expect(f.replace).not.toHaveBeenCalled();
  const saved = await f.apply(result.revision, title.id);
  expect(saved.layers[1]).toMatchObject({ id: title.id, text: "Buy <now> & save", styles: { color: "#123456", "font-size": "24px" } });
  expect(f.source()).toContain("Buy &lt;now&gt; &amp; save");
  expect(f.source()).toContain("margin: 4px");
  expect(f.source()).toContain("<span>Other</span>");
  expect(f.replace).toHaveBeenCalledOnce();
  await expect(f.apply(result.revision, title.id)).rejects.toBeInstanceOf(DesignSourceConflict);
});

it("rejects moved frames, agent changes, stale grants and destructive text replacements", async () => {
  for (const mode of ["agent", "layout", "cancel", "parent"]) {
    const f = fixture();
    const doc = await f.read();
    if (mode === "agent") f.change();
    if (mode === "layout") f.move();
    await expect(f.apply(doc.revision, mode === "parent" ? "root" : doc.layers[1]!.id, () => mode !== "cancel")).rejects.toThrow();
    expect(f.replace).not.toHaveBeenCalled();
  }
});

it("refuses ambiguous identities and patches outside the supported inline fields", async () => {
  await expect(fixture('<p data-oid="dup">One</p><p data-oid="dup">Two</p>').read()).rejects.toThrow();
  for (const patch of [{}, { text: "\ud800" }, { styles: { position: "fixed" } }, { styles: { color: "red; display:none" } },
    { styles: { "background-color": "url(https://example.com)" } }]) {
    expect(DesignRequestSchema.safeParse({ ...base, op: "design.layers.apply",
      params: { ...params, expectedRevision: "a".repeat(64), nodeId: "root", patch } }).success).toBe(false);
  }
});

it("serializes simultaneous layer saves and checks the next read against disk", async () => {
  const f = fixture();
  const doc = await f.read();
  const saves = await Promise.allSettled([f.apply(doc.revision, doc.layers[1]!.id), f.apply(doc.revision, doc.layers[1]!.id)]);
  expect(saves.map(value => value.status)).toEqual(["fulfilled", "rejected"]);
  expect(f.replace).toHaveBeenCalledOnce();
  expect((await f.read()).layers[1]?.text).toBe("Buy <now> & save");
});

it("bounds the editable tree and never exposes raw HTML or discards a child comment", async () => {
  const f = fixture('<main><p>Before<!-- keep -->After</p><script>private()</script></main>');
  const result = await f.read();
  expect(JSON.stringify(result)).not.toContain("private()");
  expect(result.layers[1]?.text).toBeUndefined();
  await expect(f.apply(result.revision, result.layers[1]!.id)).rejects.toThrow();
  await expect(fixture("<div>".repeat(70) + "too deep" + "</div>".repeat(70)).read()).rejects.toThrow();
  await expect(fixture("<i></i>".repeat(2050)).read()).rejects.toThrow();
});

it("moves a layer and restores exact authored source through revision-checked undo and redo", async () => {
  const f = fixture();
  const doc = await f.read();
  const nodeId = doc.layers[1]!.id;
  const moved = await f.edit(doc.revision, nodeId, { move: { x: 12, y: -7 } });
  expect(f.source()).toContain("12px -7px");
  const saved = f.source();
  expect(moved.restore).toBeTruthy();
  await expect(f.edit(moved.revision, "root", { restore: moved.restore })).rejects.toThrow();
  const undo = await f.edit(moved.revision, nodeId, { restore: moved.restore });
  expect(f.source()).toBe(html);
  const redo = await f.edit(undo.revision, nodeId, { restore: undo.restore });
  expect(f.source()).toBe(saved);
  f.change();
  await expect(f.edit(redo.revision, nodeId, { restore: redo.restore })).rejects.toBeInstanceOf(DesignSourceConflict);
  expect(f.replace).toHaveBeenCalledTimes(3);
});

it("rejects mixed history operations, invalid movement and undeclared instance attributes", async () => {
  const f = fixture();
  const doc = await f.read();
  for (const patch of [{ restore: randomUUID(), text: "replace" }, { move: { x: 1e8, y: 1 } },
    { options: { onclick: "bad" } }, { options: { label: "bad" } }]) {
    await expect(f.edit(doc.revision, "root", patch)).rejects.toThrow();
  }
  expect(f.replace).not.toHaveBeenCalled();
});

it("copies a nested frame with fresh identities and restores exactly through history", async () => {
  const markup = '<main data-oid="outer"><section data-oid="group"><b>Title</b></section><div data-oid="target"></div></main>';
  const f = fixture(markup);
  const original = await f.read();
  const duplicate = "copy-" + randomUUID();
  const copy = await f.edit(original.revision, "group", { transfer: { parentId: "target", duplicate } });
  expect(copy.layers.map(item => item.depth)).toEqual([0, 1, 2, 1, 2, 3]);
  expect(copy.layers[4]?.id).toBe(duplicate);
  expect(copy.layers[5]?.id).not.toBe(original.layers[2]?.id);
  expect(copy.layers[5]?.text).toBe("Title");
  const undo = await f.edit(copy.revision, "group", { restore: copy.restore });
  expect(f.source()).toBe(markup);
  await f.edit(undo.revision, "group", { restore: undo.restore });
  expect(f.source()).toContain(duplicate);
});

it("reparents a complete subtree and rejects cycles and stale moves without modifying the file", async () => {
  const f = fixture('<main data-oid="root"><section data-oid="group"><div data-oid="child"></div></section><div data-oid="dest"></div></main>');
  const original = await f.read();
  await expect(f.edit(original.revision, "group", { transfer: { parentId: "child" } })).rejects.toThrow();
  const nested = await f.edit(original.revision, "group", { transfer: { parentId: "dest" } });
  expect(nested.layers.map(item => [item.id, item.depth])).toEqual([["root", 0], ["dest", 1], ["group", 2], ["child", 3]]);
  await expect(f.edit(original.revision, "group", { transfer: { parentId: "root" } })).rejects.toThrow();
  expect(f.replace).toHaveBeenCalledTimes(1);
});

it("commits inspector and inline padding changes together and rejects unsafe or mixed declarations", async () => {
  const f = fixture();
  const doc = await f.read();
  const selected = doc.layers[1]!.id;
  for (const styles of [{ color: "red;position:fixed" }, { "background-image": "url(https://example.org)" }, { bogus: "1px" }]) {
    await expect(f.edit(doc.revision, "root", { updates: [{ nodeId: "root", styles }] })).rejects.toThrow();
  }
  expect(f.replace).not.toHaveBeenCalled();
  const next = await f.edit(doc.revision, "root", { updates: [
    { nodeId: "root", styles: { display: "flex", "padding-left": "18px", "padding-right": "18px" } },
    { nodeId: selected, styles: { "font-size": "20px" } },
  ] });
  expect(f.source()).toMatch(/padding-left:\s*18px/);
  expect(f.source()).toMatch(/padding-right:\s*18px/);
  expect(next.layers[1]?.styles["font-size"]).toBe("20px");
  expect(f.replace).toHaveBeenCalledOnce();
});

it("moves a child before a sibling and publishes its placement in the same checked write", async () => {
  const original = '<main data-oid="root"><div data-oid="tile">A</div><section data-oid="dest"><p data-oid="other">B</p></section></main>';
  const f = fixture(original);
  const doc = await f.read();
  const moved = await f.edit(doc.revision, "tile", { transfer: { parentId: "dest", beforeId: "other", styles: { position: "absolute", left: "50px" } } });
  expect(moved.layers.map(item => item.id)).toEqual(["root", "dest", "tile", "other"]);
  expect(f.source()).toMatch(/left:\s*50px/);
  expect(f.replace).toHaveBeenCalledOnce();
  await f.edit(moved.revision, "tile", { restore: moved.restore });
  expect(f.source()).toBe(original);
});
