import { beforeEach, expect, it, vi } from "vitest";
import { BLANK, useSessionsStore } from "../sessions-store";
import { offerEditUndo, reconcileResetFiles } from "../edit-undo";

const { toast, undo, discard, refresh } = vi.hoisted(() => ({
  discard: vi.fn(), refresh: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }, undo: vi.fn(),
}));
vi.mock("@/renderer/shared/ui/primitives/elements", () => ({ toast }));
vi.mock("@/renderer/shell/workbench/tabs/code-editor/draft-journal", () => ({ forgetEditorDraft: discard }));
vi.mock("@/renderer/shell/use-git-refresh-key", () => ({ triggerGitRefresh: refresh }));
vi.mock("@/renderer/platform/turns", () => ({ turnUndoReset: undo }));
vi.mock("@/renderer/state/read-caches", () => ({ invalidateTurnRows: vi.fn() }));

const prompt = { id: "edit", kind: "text", role: "user", text: "replacement", createdAt: 3 } as const;
const state = () => useSessionsStore.getState();
beforeEach(() => {
  state().clearAll();
  vi.clearAllMocks();
  state().setSession("chat", { ...BLANK, cwd: "/repo", agentId: "codex", messages: [prompt] });
});

it.each(["removed", "answer", "other", "workspace"])("retires the action after %s and ignores stale clicks", reason => {
  offerEditUndo("chat", "/repo", "reset", "edit", 2, vi.fn());
  const { action } = toast.success.mock.calls[0][1];
  if (reason === "workspace") state().patchSession("chat", { cwd: "/other" });
  else state().patchSession("chat", { messages: reason === "removed" ? [] :
    [prompt, { ...prompt, role: reason === "answer" ? "agent" : "user", id: reason }] });
  expect(toast.dismiss).toHaveBeenCalledOnce();
  action.onClick();
  expect(undo).not.toHaveBeenCalled();
});

it("accepts one click, hydrates the restored chat and confirms it", async () => {
  undo.mockResolvedValueOnce({ restored: [], transcriptRestored: true });
  const hydrate = vi.fn();
  offerEditUndo("chat", "/repo", "reset", "edit", 2, hydrate);
  const [label, { action }] = toast.success.mock.calls[0];
  expect(label).toBe("2 later messages removed");
  action.onClick(); action.onClick();
  await vi.waitFor(() => expect(hydrate).toHaveBeenCalledOnce());
  expect(undo).toHaveBeenCalledOnce();
  expect(toast.success.mock.calls[1][0]).toBe("2 later messages are back");
});

it("offers Undo while another prompt is waiting", () => {
  state().patchSession("chat", { messages: [prompt, { ...prompt, id: "waiting", queued: true }] });
  offerEditUndo("chat", "/repo", "reset", "edit", 2, vi.fn());
  expect(toast.success).toHaveBeenCalledOnce();
});

it("keeps Undo through a failed start before the first answer", () => {
  offerEditUndo("chat", "/repo", "reset", "edit", 2, vi.fn());
  state().patchSession("chat", { messages: [prompt, { id: "error", kind: "error_notice", message: "failed",
    severity: "error", recoverable: false, createdAt: 4, turnFailure: { turnId: "edit", kind: "unknown" } }] });
  expect(toast.dismiss).not.toHaveBeenCalled();
});

it.each(["/personal/a", "/organization/a", "cloud://organization/a"])("retires only files replaced by a reset or undo in %s", folder => {
  reconcileResetFiles(folder, [
    { path: "a", result: "restored" }, { path: "b", result: "merged" }, { path: "c", result: "deleted" },
    { path: "d", result: "conflict" }, { path: "e", result: "skipped" },
  ]);
  expect(discard.mock.calls).toEqual([[folder, "a"], [folder, "b"], [folder, "c"]]);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(folder);
});
