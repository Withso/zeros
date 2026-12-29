import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { BoatCloudV2Compute, deleteBoatMachine } from "./boat.js";
import { CloudProviderError } from "./provider-error.js";

const id = `bdop_${"a".repeat(32)}`, sandbox = "bx_child123";
const operation = { id, status: "pending", stage: "removing", kind: "sandbox", targetId: sandbox, requestedAt: "2026-12-29T00:00:00Z", completedAt: null };
const gone = () => new CloudProviderError("provider_not_found", "gone", false, { httpStatus: 404 });
const workspace = { kind: "workspace", workspaceId: "w", organizationId: "o" } as const;
function fixture(preview = false) {
  const request = vi.fn(), recordDeletion = vi.fn(), warn = vi.fn();
  const compute = new BoatCloudV2Compute({ request }, undefined, undefined, {
    channel: "alpha", ...(preview ? { previewScope: "preview" } : {}), recordDeletion, warn,
  });
  return { compute, request, recordDeletion, warn };
}

describe("Boat machine deletion", () => {
  it("returns only receipt fields and never equates acceptance with completion", async () => {
    const { compute, request } = fixture();
    request.mockResolvedValue({ operation: { ...operation, extra: "private" } });
    expect(await compute.delete(sandbox)).toEqual(operation);
    expect(request).toHaveBeenCalledExactlyOnceWith(`/sandboxes/${sandbox}`, { method: "DELETE", confirmDelete: sandbox });
  });
  it("preserves a missing completion time and an omitted stage", async () => {
    const { compute, request } = fixture();
    const completed = { id, status: "completed", kind: "sandbox", targetId: sandbox, requestedAt: operation.requestedAt, completedAt: null };
    request.mockResolvedValue({ operation: completed });
    expect(await compute.delete(sandbox)).toEqual(completed);
    expect(await compute.deletionOperation(id, sandbox)).toEqual(completed);
  });
  it("keeps the receipt if Boat adds a new deletion stage", async () => {
    const { compute, request } = fixture();
    request.mockResolvedValue({ operation: { ...operation, stage: "future_stage" } });
    expect(await compute.delete(sandbox)).toMatchObject({ id, status: "pending", targetId: sandbox });
    expect(await compute.deletionOperation(id, sandbox)).toMatchObject({ id, status: "pending", targetId: sandbox });
  });
  it("keeps old and already-gone replies successful and rejects transport failure", async () => {
    const { compute, request } = fixture();
    request.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(gone()).mockRejectedValueOnce(new Error("unreachable"));
    await expect(compute.delete(sandbox)).resolves.toBeUndefined();
    await expect(compute.delete(sandbox)).resolves.toBeUndefined();
    await expect(compute.delete(sandbox)).rejects.toThrow("unreachable");
  });
  it("does not record a different machine, bad receipt or preview operation", async () => {
    for (const [receipt, preview] of [[{ ...operation, id: "../bad" }, false], [{ ...operation, targetId: "bx_other123" }, false], [operation, true]] as const) {
      const { compute, request, recordDeletion } = fixture(preview);
      request.mockResolvedValue({ operation: receipt });
      await deleteBoatMachine(compute, sandbox, workspace);
      expect(recordDeletion).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
    }
  });
  it("records the owner once, even if writing fails and a later retry sees 404", async () => {
    const { compute, request, recordDeletion, warn } = fixture();
    request.mockResolvedValueOnce({ operation }).mockRejectedValueOnce(gone());
    recordDeletion.mockRejectedValueOnce(new Error("private"));
    await deleteBoatMachine(compute, sandbox, workspace);
    await deleteBoatMachine(compute, sandbox, workspace);
    expect(recordDeletion).toHaveBeenCalledExactlyOnceWith(operation, workspace);
    expect(warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });
  it.each(["workspace", "recovery", "backup-copy"] as const)("records the caller's %s kind with a single DELETE", async kind => {
    const { compute, request, recordDeletion } = fixture();
    request.mockResolvedValue({ operation });
    const machine = { ...workspace, kind };
    await deleteBoatMachine(compute, sandbox, machine);
    expect(request).toHaveBeenCalledExactlyOnceWith(`/sandboxes/${sandbox}`, { method: "DELETE", confirmDelete: sandbox });
    expect(recordDeletion).toHaveBeenCalledExactlyOnceWith(operation, machine);
  });
  it("reads a matching operation, distinguishes unknown, and never polls an invalid id", async () => {
    const { compute, request } = fixture();
    request.mockResolvedValueOnce({ operation }).mockRejectedValueOnce(gone())
      .mockResolvedValueOnce({ operation: { ...operation, targetId: "bx_other123" } })
      .mockResolvedValueOnce({ operation: { ...operation, id: `bdop_${"b".repeat(32)}` } });
    expect(await compute.deletionOperation(id, sandbox)).toEqual(operation);
    expect(request).toHaveBeenCalledWith(`/deletion-operations/${id}`, expect.objectContaining({ method: "GET" }));
    expect(await compute.deletionOperation(id, sandbox)).toBeNull();
    await expect(compute.deletionOperation(id, sandbox)).rejects.toThrow();
    await expect(compute.deletionOperation(id, sandbox)).rejects.toThrow();
    await expect(compute.deletionOperation("../bad", sandbox)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(4);
    const preview = fixture(true);
    await expect(preview.compute.deletionOperation(id, sandbox)).rejects.toThrow();
    expect(preview.request).not.toHaveBeenCalled();
  });
  it("routes production machine deletes through the receipt writer", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"));
    const sites = (pattern: RegExp) => files.flatMap(name => [...readFileSync(root + name, "utf8").matchAll(pattern)].map(() => name)).sort();
    // Rehearsal (runner + stage-retention via live.ts) and dev-environment/local-cleanup.mjs
    // operate outside the control plane, without a durable receipt store.
    expect(sites(/\bports\.boat\.delete\(/g)).toEqual(["rehearsal/runner.ts", "rehearsal/stage-retention.ts"]);
    expect(sites(/\bcompute\.delete\(/g)).toEqual(["boat.ts", "rehearsal/live.ts"]);
    expect(sites(/\bdeleteBoatMachine\(compute,/g)).toEqual([
      "computer.ts", "lifecycle.ts", "lifecycle.ts", "lifecycle.ts",
      "ready-copies.ts", "ready-copies.ts", "recovery.ts", "shared-base.ts", "shared-base.ts",
    ]);
  });
});
