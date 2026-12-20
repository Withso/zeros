import type * as Engine from "@zeros/design-engine/host/git-state";
import { designCheckouts, designHostMeta, samePath } from "../host-state";

export const getWorkspaceByPath: typeof Engine.getWorkspaceByPath = target => designCheckouts().find(workspace => samePath(workspace.path, target)) ?? null;
export const listWorkspaces: typeof Engine.listWorkspaces = filter => filter?.archived === true ? [] : designCheckouts();
// Per worker process, like the desktop's workspace_meta row: only Design's legacy ACL bookkeeping reads it.
export const getWorkspaceMeta: typeof Engine.getWorkspaceMeta = (workspaceId, key) => designHostMeta.get(`${workspaceId}\0${key}`) ?? null;
export const setWorkspaceMeta: typeof Engine.setWorkspaceMeta = (workspaceId, key, value) => { designHostMeta.set(`${workspaceId}\0${key}`, value); };
