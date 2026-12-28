import { type CreateWorkspaceArgs, workspaceCreate } from "../platform/git";

export async function createPreparedWorkspace(args: CreateWorkspaceArgs) {
  const created = await workspaceCreate(args);
  if (created?.baseRefresh) {
    void import("./workspace-base-toast")
      .then(({ observeBaseRefresh }) => observeBaseRefresh(created))
      .catch(() => {});
  }
  return created;
}
