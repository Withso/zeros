import { describe, expect, it } from "vitest";
import type { DesignLocalHistoryCheckpoint } from "@zeros/design-web";
import type { DesignFrameRestorePoint } from "../document";
import {
  catalogDesignHistoryEntry,
  catalogDesignHistoryBytes,
  documentDesignHistoryEntry,
  dropDesignDocumentSteps,
  geometryDesignHistoryEntry,
  frameDesignHistoryEntry,
  pruneWorkspaceDesignFrameHistory,
  pruneWorkspaceDesignHistory,
  MAX_DESIGN_HISTORY_BYTES,
  MAX_DESIGN_HISTORY_ENTRIES,
  type WorkspaceDesignHistoryEntry,
} from "../workspace-history";
import type { DesignCatalogChange } from "../page-history";

const removed = "page-b/home.html";
const kept = "page-a/home.html";
function point(file: string): DesignFrameRestorePoint {
  return {
    file,
    source: "<main></main>",
    geometry: { x: 0, y: 0, w: 100, h: 100, z: 0 },
  };
}
function transfer(): Extract<
  WorkspaceDesignHistoryEntry,
  { kind: "transfer" }
> {
  return {
    kind: "transfer",
    frame: kept,
    changes: [],
    beforeHistory: [],
    afterHistory: [],
    bytes: 128,
  };
}

describe("deleted Design frame history", () => {
  it("forgets the newest steps of one frame's document and leaves all others", () => {
    const document = (frame: string) => documentDesignHistoryEntry(frame);
    const [first, other, second] = [document("a.html"), document("b.html"), document("a.html")];
    const structure = geometryDesignHistoryEntry([{ file: "a.html", before: { x: 0, y: 0, w: 1, h: 1, z: 0 }, after: { x: 1, y: 0, w: 1, h: 1, z: 0 } }]);
    const state = { undo: [first, other, structure, second], redo: [document("a.html")], bytes: 0 };
    state.bytes = [...state.undo, ...state.redo].reduce((sum, { bytes }) => sum + bytes, 0);
    dropDesignDocumentSteps(state, "undo", "a.html", 1);
    expect(state.undo).toEqual([first, other, structure]);
    dropDesignDocumentSteps(state, "undo", "a.html", Infinity);
    expect(state.undo).toEqual([other, structure]);
    expect(state.redo).toHaveLength(1);
    expect(state.bytes).toBe(other.bytes + structure.bytes + state.redo[0]!.bytes);
  });

  it("prunes earlier deleted-frame entries by the exact removed page folder", () => {
    const deleted = frameDesignHistoryEntry(point(removed), null);
    const survivor = documentDesignHistoryEntry("page-beta/home.html");
    const state = {
      undo: [survivor, deleted],
      redo: [deleted],
      bytes: survivor.bytes + 2 * deleted.bytes,
    };
    pruneWorkspaceDesignFrameHistory(state, new Set(), "page-b");
    expect(state).toEqual({
      undo: [survivor],
      redo: [],
      bytes: survivor.bytes,
    });
  });
  it.each([
    "document",
    "frame",
    "transfer-frame",
    "transfer-before",
    "transfer-after",
    "checkpoint-before",
    "checkpoint-after",
  ])(
    "prunes %s references from both stacks with exact byte accounting",
    (kind) => {
      let deleted: WorkspaceDesignHistoryEntry;
      if (kind === "document") deleted = documentDesignHistoryEntry(removed);
      else if (kind === "frame")
        deleted = frameDesignHistoryEntry(point(removed), null);
      else {
        deleted = transfer();
        if (kind === "transfer-frame") deleted.frame = removed;
        else if (kind === "transfer-before")
          deleted.changes = [{ before: point(removed), after: null }];
        else if (kind === "transfer-after")
          deleted.changes = [{ before: null, after: point(removed) }];
        else {
          const checkpoint = {
            documentId: `frame:${removed}`,
          } as DesignLocalHistoryCheckpoint;
          deleted[
            kind === "checkpoint-before" ? "beforeHistory" : "afterHistory"
          ] = [checkpoint];
        }
      }
      const survivor = documentDesignHistoryEntry(kept);
      const state = {
        undo: [survivor, deleted],
        redo: [deleted, survivor],
        bytes: 2 * (survivor.bytes + deleted.bytes),
      };
      pruneWorkspaceDesignFrameHistory(state, new Set([removed]));
      expect(state).toEqual({
        undo: [survivor],
        redo: [survivor],
        bytes: 2 * survivor.bytes,
      });
    },
  );
});

describe("catalog history uses the existing retention limits", () => {
  function change(source = "before"): DesignCatalogChange {
    const canvas: DesignCatalogChange["before"]["canvas"] = { version: 3, frames: {}, frame_info: {},
      foundation: { schemaVersion: 1, parameters: [], variants: [], components: [] },
      pages: [{ id: "a", title: "A", folder: "a", frames: [], extension: { native: "keep" } }] };
    return {
      before: { directory: "Design", registration: { file: "Design/meta/design.toml", source: "registration" }, canvas },
      after: { directory: "Design", registration: { file: "Design/meta/design.toml", source: "registration" }, canvas },
      sources: [{ file: "Design/a/home.html", before: source, after: null }],
    };
  }
  it("counts source, metadata extensions and both sides' document checkpoints", () => {
    const input = change();
    const entry = catalogDesignHistoryEntry(input, "a", [{ bytes: 4096 } as DesignLocalHistoryCheckpoint]);
    const initialBytes = entry.bytes;
    expect(initialBytes).toBeGreaterThan(JSON.stringify(input).length * 2);
    entry.afterHistory.push({ bytes: 8192 } as DesignLocalHistoryCheckpoint);
    expect(catalogDesignHistoryBytes(entry)).toBe(initialBytes + 8192);
    const large = change("x".repeat(MAX_DESIGN_HISTORY_BYTES / 2));
    const oversized = catalogDesignHistoryEntry(large);
    const state = { undo: [oversized], redo: [], bytes: oversized.bytes };
    pruneWorkspaceDesignHistory(state);
    expect(state).toEqual({ undo: [], redo: [], bytes: 0 });
  });
  it("keeps optional item identity inside the same bounded entry and accounts for it", () => {
    const input = change();
    const entry = catalogDesignHistoryEntry(input, "a", [], true, "item_1");
    expect(entry).toMatchObject({ kind: "catalog", pageId: "a", itemId: "item_1" });
    expect(entry.bytes).toBe(JSON.stringify(input).length * 2 + 256 + ("a".length + "item_1".length) * 2);
    expect(catalogDesignHistoryEntry(input)).not.toHaveProperty("itemId");
  });
  it("bounds mixed catalog/document entries across both stacks", () => {
    const catalog = catalogDesignHistoryEntry(change());
    const document = documentDesignHistoryEntry("a/home.html");
    const state = { undo: Array.from({ length: MAX_DESIGN_HISTORY_ENTRIES }, () => catalog), redo: [document],
      bytes: catalog.bytes * MAX_DESIGN_HISTORY_ENTRIES + document.bytes };
    pruneWorkspaceDesignHistory(state);
    expect(state.undo.length + state.redo.length).toBe(MAX_DESIGN_HISTORY_ENTRIES);
    expect(state.bytes).toBe(catalog.bytes * (MAX_DESIGN_HISTORY_ENTRIES - 1) + document.bytes);
  });
});
