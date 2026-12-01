import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { useOpenChatFileInWorkbench } from "../use-open-file";

const f = vi.hoisted(() => ({ wake: vi.fn(async () => {}), dispatch: vi.fn(), canOpen: true }));
vi.mock("../../../platform/bridge/active-bridge", async (original) => {
  const { WorkspaceRuntimeClient } = await import("../../../platform/bridge/workspace-runtime-client");
  const bridge = Object.assign(Object.create(WorkspaceRuntimeClient.prototype), {
    statusForWorkspace: () => "disconnected",
    openWorkspace: f.wake,
  });
  return { ...await original<object>(), getActiveBridge: () => bridge };
});
vi.mock("../../../state/cloud-workspace-wake", async (original) => ({
  ...await original<object>(), canOpenCloudWorkspace: () => f.canOpen,
}));
vi.mock("../../../state/store", async (original) => ({
  ...await original<object>(),
  useWorkspaceStore: { getState: () => ({ workbenchByScope: {}, dispatch: f.dispatch }) },
}));

it("opens a Cloud file tab immediately and explicitly wakes the file's workspace", () => {
  let open!: ReturnType<typeof useOpenChatFileInWorkbench>;
  function Reference() { open = useOpenChatFileInWorkbench(); return null; }
  renderToStaticMarkup(createElement(Reference));
  const target = { organizationId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222" };
  const cwd = cloudWorkspaceKey(target);
  open(cwd, "../outside.ts");
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.wake).not.toHaveBeenCalled();
  open(cwd, "src/auth/login.ts");
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.wake).toHaveBeenCalledWith(expect.objectContaining(target), { reason: "interaction" });
});
