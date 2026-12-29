import { expect, it } from "vitest";
import { batchRequest, bulkRequest } from "../drive/batch";
import { budgetRemovals, retainFile, retainVersion, receiptCutoff } from "../drive/retention";
import { combine, prepare, localLimits, type DriveView, type Operation } from "../drive/rules";

const view: DriveView = {
  count: () => 10_000,
  taken: () => false,
  fileAt: () => undefined,
  head: () => undefined,
  version: () => undefined,
  prior: () => undefined,
  save: () => undefined,
  group() {
    throw new Error("No group");
  },
};
const op: Operation = {
  operation: "save",
  path: "notes",
  drive: "d",
  base: null,
  content: { sha256: "h", bytes: 3 },
  writer: { who: "person" },
  saveId: "00000000-0000-4000-8000-000000000001",
};
it("applies the adapter's file limit to individual and batch saves", () => {
  const limits = { ...localLimits, files: 100_000 };
  expect(() => prepare(view, op, 0, localLimits)).toThrow(expect.objectContaining({ code: "full" }));
  expect(prepare(view, op, 0, limits)).toMatchObject({ path: "notes" });
  expect(batchRequest(view, 90_000, true, limits)).toBe('["undo"]');
  expect(() => batchRequest(view, 90_001, true, limits)).toThrow(expect.objectContaining({ code: "full" }));
});
it("accounts for the final newline under a smaller text limit", () => {
  const add = prepare(view, { ...op, operation: "add" }, 0, { ...localLimits, textBytes: 3, files: 100_000 });
  if ("answer" in add) throw new Error("Unexpected retry");
  expect(() => combine(add, new TextEncoder().encode("abc"))).toThrow(expect.objectContaining({ code: "size" }));
});
it("protects the whole batch for 30 days only above twenty files", () => {
  expect(batchRequest(view, 20, false, localLimits)).not.toBe(bulkRequest);
  expect(batchRequest(view, 21, false, localLimits)).toBe(bulkRequest);
  const cutoff = receiptCutoff(0, 30);
  expect(retainFile({ deleted_at: cutoff + 1, bulk: true }, 0)).toBe("protect");
  expect(retainFile({ deleted_at: cutoff, bulk: true }, 0)).toBe("expire");
  expect(retainFile({ deleted_at: cutoff + 1, bulk: false }, 0)).toBe("inspect");
});
it("evicts the oldest unpinned rows only up to the history budget", () => {
  expect(retainVersion({ created_at: 0, replaced_at: 1, pinned: true }, 100)).toBe("pinned");
  const page = [{ bytes: 7 }, { bytes: 3 }, { bytes: 15 }];
  expect(budgetRemovals(page, 25, 16)).toEqual(page.slice(0, 2));
  expect(budgetRemovals(page, 25, 25)).toEqual([]);
  expect(budgetRemovals(page, 40, 10)).toEqual(page);
});
