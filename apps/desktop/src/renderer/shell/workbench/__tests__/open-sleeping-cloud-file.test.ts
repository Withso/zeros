import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudWorkspaceKey } from "../../../platform/bridge/cloud-workspace-key";
import { useOpenChatFileInWorkbench } from "../use-open-file";

const f = vi.hoisted(() => ({ wake: vi.fn(async () => {}), dispatch: vi.fn(), files: new Map<string, string[]>(), wakesOnUseUntil: undefined as string | null | undefined }));
vi.mock("../../../platform/bridge/active-bridge", async (original) => {
  const { WorkspaceRuntimeClient } = await import("../../../platform/bridge/workspace-runtime-client");
  const bridge = Object.assign(Object.create(WorkspaceRuntimeClient.prototype), {
    statusForWorkspace: () => "disconnected",
    openWorkspace: f.wake,
  });
  return { ...await original<object>(), getActiveBridge: () => bridge };
});
vi.mock("../../../state/cloud-workspace-catalog", async (original) => ({
  ...await original<object>(), cloudWorkspaceDocument: () => ({ status: "stopped", wakesOnUseUntil: f.wakesOnUseUntil }),
}));
vi.mock("../../../state/cloud-workspace-wake", async (original) => ({
  ...await original<object>(), canOpenCloudWorkspace: () => true,
}));
vi.mock("../../workspace-files-cache", async (original) => ({
  ...await original<object>(), peekWorkspaceFiles: (folder: string) => f.files.get(folder),
}));
vi.mock("../../../state/store", async (original) => ({
  ...await original<object>(),
  useWorkspaceStore: { getState: () => ({ workbenchByScope: {}, dispatch: f.dispatch }) },
}));

beforeEach(() => {
  vi.clearAllMocks();
  f.files.clear();
  f.wakesOnUseUntil = undefined;
});

function renderReference() {
  let open!: ReturnType<typeof useOpenChatFileInWorkbench>;
  function Reference() { open = useOpenChatFileInWorkbench(); return null; }
  renderToStaticMarkup(createElement(Reference));
  return open;
}
const target = { organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222" };
const cwd = cloudWorkspaceKey(target);

it("opens a Cloud file tab immediately and explicitly wakes the file's workspace", () => {
  const open = renderReference();
  open(cwd, "../outside.ts");
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.wake).not.toHaveBeenCalled();
  open(cwd, "src/auth/login.ts");
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.wake).toHaveBeenCalledWith(expect.objectContaining(target), { reason: "interaction" });
});

it.each([[10, 1], [-10, 0]])("with the sleep rules opens the tab and wakes only while use still does (%s minutes left)", (minutes, wakes) => {
  f.wakesOnUseUntil = new Date(Date.now() + minutes * 60_000).toISOString();
  renderReference()(cwd, "src/auth/login.ts");
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.wake).toHaveBeenCalledTimes(wakes);
});

it("leaves an unverified basename inert in a sleeping Cloud workspace", () => {
  f.files.set(cloudWorkspaceKey({ ...target, workspaceId: "44444444-4444-4444-8444-444444444444" }), ["src/auth/login.ts"]);
  renderReference()(cwd, "login.ts");
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.wake).not.toHaveBeenCalled();
});

it("uses the exact workspace's cached basename match and preserves Local file opening", () => {
  const local = "/personal/local";
  f.files.set(cwd, ["src/auth/login.ts"]);
  f.files.set(local, ["local/login.ts"]);
  const open = renderReference();
  open(cwd, "login.ts");
  expect(f.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ scope: cwd, updates: expect.objectContaining({ filePath: "src/auth/login.ts" }) }));
  open(local, "login.ts");
  expect(f.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ scope: local, updates: expect.objectContaining({ filePath: "local/login.ts" }) }));
  expect(f.wake).toHaveBeenCalledOnce();
});
