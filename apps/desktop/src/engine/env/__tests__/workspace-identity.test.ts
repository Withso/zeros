import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { setWorkspaceLinkResolver, workspaceLinkEnv, workspaceScriptIdentity } from "../workspace-identity";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it("binds a canonical workspace to its root even in a terminal subdirectory", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-identity-")); roots.push(root);
  const child = path.join(root, "src"); fs.mkdirSync(child);
  const workspace = { path: root, canonicalId: "11111111-1111-4111-8111-111111111111" };
  expect(workspaceScriptIdentity(child, workspace)).toEqual({
    ZEROS_WORKSPACE_CANONICAL_ID: workspace.canonicalId, ZEROS_WORKSPACE_ROOT: fs.realpathSync(root),
  });
  expect(workspaceScriptIdentity(os.tmpdir(), workspace)).toEqual({});
  expect(workspaceScriptIdentity(root, { ...workspace, canonicalId: "local-main" })).toEqual({});
  expect(workspaceScriptIdentity(root)).toEqual({});
  fs.symlinkSync(os.tmpdir(), path.join(root, "outside"));
  expect(workspaceScriptIdentity(path.join(root, "outside"), workspace)).toEqual({});
});

it("adds the registered workspace link and nothing once it is released", () => {
  const release = setWorkspaceLinkResolver((folder) => (folder.startsWith("/repo/wt") ? "zeros-dev://local/w/7" : null));
  const replaced = setWorkspaceLinkResolver(() => { throw new Error("registry unavailable"); });
  try {
    expect(workspaceLinkEnv("/repo/wt")).toEqual({});
    replaced();
    expect(workspaceLinkEnv("/repo/wt")).toEqual({});
    const again = setWorkspaceLinkResolver((folder) => (folder.startsWith("/repo/wt") ? "zeros-dev://local/w/7" : null));
    // A stale release from an earlier owner leaves the current resolver in place.
    release();
    expect(workspaceLinkEnv("/repo/wt/src")).toEqual({ ZEROS_WORKSPACE_URL: "zeros-dev://local/w/7" });
    expect(workspaceLinkEnv("/elsewhere")).toEqual({});
    expect(workspaceLinkEnv(undefined)).toEqual({});
    again();
  } finally { replaced(); }
  expect(workspaceLinkEnv("/repo/wt")).toEqual({});
});
