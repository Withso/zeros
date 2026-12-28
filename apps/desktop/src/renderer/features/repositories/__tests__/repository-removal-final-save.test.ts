import { inspectRemoval, type RemovalPreview } from "../repository-removal-preview";
import type { Workspace } from "../../../platform/git";
import { folderIsOwnedByProject } from "../../../state/workspace-resolution";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { clearTerminalFolders, useTerminalStore } from "../../../shell/terminal/terminal-store";
import { useTerminalPanelLayoutStore } from "../../../shell/terminal/terminal-panel-layout";

// Execute the real handler with its product dependencies replaced. Rendering
// the surrounding settings forms is unrelated to the destructive continuation.
const file=ts.createSourceFile("repositories-panel.tsx",readFileSync(
  new URL("../repositories-panel.tsx",import.meta.url),"utf8"),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
let handler:ts.Expression|undefined;
const visit=(node:ts.Node)=>{
  if(ts.isVariableDeclaration(node)&&node.name.getText(file)==="handleRemove")handler=node.initializer;
  ts.forEachChild(node,visit);
};
visit(file);
if(!handler)throw new Error("Repository removal handler missing");
const code=ts.transpileModule(`(${handler.getText(file)})`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;

const cloudId = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";

async function fixture(options: { sibling?: boolean; offline?: boolean; cloudOnly?: boolean; organizationId?: string } = {}){
  const project={id:"repository-fixture",repoRoot:"/repo",repoSlug:"fixture",name:"Fixture"};
  const workspace={id:"ws_local",repoRoot:"/repo",repoSlug:"fixture",path:"/repo/worktree",branch:"work",
    organizationId: options.organizationId ?? null} as Workspace;
  const sibling = { ...workspace, id: "ws_keep", path: "/home/zeros/workspaces/fixture/keep", repoRoot: "/other" };
  const all = [{ ...workspace, id: cloudId }, sibling, ...(options.cloudOnly ? [] : [workspace])];
  const projects = [project,{id:"other",repoRoot:"/other",repoSlug:options.sibling ? "fixture" : "other"}];
  const preview = await new Promise<RemovalPreview>(resolve => {
    inspectRemoval(project, all, [], async () => {
      if (options.offline) throw new Error("offline");
      return { workspaces: all };
    }, async () => 0, value => { if (!value.checking) resolve(value); });
  });
  const effects=Object.fromEntries(["setBusy","dispatch","onOpenChange","removeProject","clearRepoPerformanceSnapshots",
    "clearChangesFilters","forgetChangesSnapshots","forgetReviewCachesForFolders","forgetFileSearches","forgetPrCachesForWorkspace","forgetViewedWorkspaces","forgetLastRunActions","forgetPinnedWorkspaces","forgetSectionWorkspaces",
    "clearTerminalFolders","clearChatPaneFolders","clearDashboardRepoFilter","forgetRepositoryVisibility",
    "forgetRepositoryCollapsed","commitWorkspaceDeleted","forgetAdoptedWorktree","forgetWorkspaceVisibility","clearRepoSettings","notifyProjectsChanged","notifyWorkspacesChanged",
    "dbDeleteChat","setSetting"].map(name=>[name,vi.fn()]));
  const toast={success:vi.fn(),warning:vi.fn(),error:vi.fn()};
  const workspaceDelete=vi.fn().mockResolvedValue(undefined);
  effects.dbDeleteChat.mockResolvedValue(undefined);
  const chats = options.sibling ? [{id:"owned",folder:workspace.path+"/src"},{id:"keep",folder:sibling.path+"/src"}] : [];
  const scope={...effects,removing:{current:false},project,chats,activeChatId:"keep",newAgentFolder:null,
    projects,loadProjects:()=>projects,preview,cloud:false,owner:{team:null,bridge:null},getActiveTeamId:()=>null,
    getActiveBridge:()=>null,isRemoteDestinationValue:()=>false,folderIsOwnedByProject,
    isLocalMainWorkspace:()=>false,localMainWorkspaceId:(slug:string)=>`local:${slug}`,workspaceDelete,toast};
  const run=new Function(...Object.keys(scope),`return ${code}`)(...Object.values(scope)) as ()=>Promise<void>;
  return {run,effects,toast,workspaceDelete,projects};
}

describe("repository removal final-save continuation",()=>{
  it("does not issue a Cloud delete from a Local repository", async () => {
    const f = await fixture({cloudOnly:true});
    await f.run();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
  });

  it.each([undefined, "organization"])("retains the Local deletion continuation for %s", async organizationId => {
    const f=await fixture({organizationId});await f.run();
    expect(f.workspaceDelete).toHaveBeenCalledExactlyOnceWith({
      workspaceId:"ws_local", includeBranch:false, expectedRepoRoot:"/repo",
    });
    expect(f.effects.commitWorkspaceDeleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id:"ws_local" }));
    expect(f.effects.forgetViewedWorkspaces).toHaveBeenCalledExactlyOnceWith(["/repo"]);
    for (const forget of [f.effects.forgetLastRunActions, f.effects.forgetPinnedWorkspaces, f.effects.forgetSectionWorkspaces])
      expect(forget).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.effects.clearDashboardRepoFilter).toHaveBeenCalledOnce();
    expect(f.effects.forgetRepositoryVisibility).toHaveBeenCalledOnce();
    expect(f.effects.forgetFileSearches).toHaveBeenCalledOnce();
    expect(f.effects.removeProject).toHaveBeenCalledExactlyOnceWith("repository-fixture");
    expect(f.toast.success).toHaveBeenCalledOnce();
    expect(f.toast.error).not.toHaveBeenCalled();
  });

  it.each([true,false])("preserves sibling chats, navigation, filters and run actions, offline %s", async offline => {
    const f=await fixture({sibling:true,offline});
    await Promise.all([f.run(),f.run()]);
    expect(f.workspaceDelete).toHaveBeenCalledExactlyOnceWith({
      workspaceId:"ws_local", includeBranch:false, expectedRepoRoot:"/repo",
    });
    expect(f.effects.dbDeleteChat).toHaveBeenCalledExactlyOnceWith("owned");
    expect(f.effects.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({type:"OPEN_WORKSPACE"}));
    expect(f.effects.clearDashboardRepoFilter).not.toHaveBeenCalled();
    expect(f.effects.forgetRepositoryVisibility).not.toHaveBeenCalled();
    expect(f.effects.forgetLastRunActions).not.toHaveBeenCalled();
    expect(f.effects.commitWorkspaceDeleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({id:"ws_local"}));
  });

  it("clears the repository's terminals and panel layouts through the removal handler", async () => {
    const f = await fixture();
    f.effects.clearTerminalFolders.mockImplementation(clearTerminalFolders);
    const terminal = useTerminalStore.getState();
    const layout = useTerminalPanelLayoutStore.getState();
    const root = terminal.createSession("/repo");
    const descendant = terminal.createSession("/repo/worktree/packages/app");
    const unrelated = terminal.createSession("/other");
    for (const folder of [root.folder, descendant.folder, unrelated.folder])
      layout.setHeightPct(63, folder);
    try {
      await f.run();
      expect(f.effects.clearTerminalFolders).toHaveBeenCalledExactlyOnceWith(
        ["/repo", "/repo/worktree"],
        "repository-fixture",
        [],
      );
      expect(useTerminalStore.getState().sessions.map(({ id }) => id)).toEqual([unrelated.id]);
      expect([...useTerminalPanelLayoutStore.getState().layouts.keys()]).toEqual([unrelated.folder]);
    } finally {
      useTerminalStore.setState(useTerminalStore.getInitialState(), true);
      useTerminalPanelLayoutStore.setState(useTerminalPanelLayoutStore.getInitialState(), true);
    }
  });

  it("closes without deleting if the project moved while the dialog was open", async () => {
    const f = await fixture();
    f.projects[0] = { ...f.projects[0], repoRoot: "/new" };
    await f.run();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.effects.onOpenChange).toHaveBeenCalledWith(false);
  });

  it("keeps chats in a nested worktree after a failed deletion", async () => {
    const f = await fixture({sibling:true});
    f.workspaceDelete.mockRejectedValue(new Error("fixture deletion failed"));
    await f.run();
    expect(f.effects.dbDeleteChat).not.toHaveBeenCalled();
    expect(f.effects.commitWorkspaceDeleted).not.toHaveBeenCalled();
    expect(f.toast.warning).toHaveBeenCalledOnce();
  });

  it("retains Viewed marks for a worktree whose deletion failed", async () => {
    const f = await fixture();
    f.workspaceDelete.mockRejectedValue(new Error("fixture deletion failed"));
    await f.run();
    expect(f.effects.forgetViewedWorkspaces).toHaveBeenCalledExactlyOnceWith(["/repo"]);
    expect(f.effects.forgetLastRunActions).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.effects.forgetPinnedWorkspaces).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.effects.forgetSectionWorkspaces).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.toast.warning).toHaveBeenCalledOnce();
  });
});
