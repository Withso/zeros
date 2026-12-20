import { expect, it, vi } from "vitest";
import type { Workspace } from "../../platform/git";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("../../shared/ui/primitives/elements", () => ({ toast }));
const { toastRunFailure } = await import("../run-failure-toast");

const row = (id: string, path: string) => ({ id, name: id, branch: `feature/${id}`, path }) as unknown as Workspace;
const local = row("local", "/repo/local");
const cloud = row("cloud", "cloud://11111111-1111-4111-8111-111111111111/66666666-6666-4666-8666-666666666666");

it.each([local, cloud])("toasts a run failure with Open workspace only when the workspace is not on screen ($id)", (workspace) => {
  toast.error.mockClear();
  const open = vi.fn();
  toastRunFailure({ folder: workspace.path, workspaces: [local, cloud], onScreenWorkspaceId: workspace.id, open });
  expect(toast.error).not.toHaveBeenCalled();
  toastRunFailure({ folder: workspace.path, workspaces: [local, cloud], onScreenWorkspaceId: null, open });
  expect(toast.error).toHaveBeenCalledOnce();
  const [title, options] = toast.error.mock.calls[0]!;
  expect(title).toMatch(/^Run failed in /);
  expect(options.action.label).toBe("Open workspace");
  options.action.onClick();
  expect(open).toHaveBeenCalledWith(workspace);
});

it("stays quiet for a folder the sidebar does not list", () => {
  toast.error.mockClear();
  toastRunFailure({ folder: "/repo/gone", workspaces: [local], onScreenWorkspaceId: null, open: vi.fn() });
  expect(toast.error).not.toHaveBeenCalled();
});
