import { inspectRemoval, type RemovalPreview } from "../repository-removal-preview";
import type { Workspace } from "../../../platform/git";
import { folderIsOwnedByProject, folderIsWithinRoot, indexWorkspaceRoots, liveWorkspaceIdForFolder } from "../../../state/workspace-resolution";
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
    inspectRemoval(project, all, async () => {
      if (options.offline) throw new Error("offline");
      return { workspaces: all };
    }, async () => 0, value => { if (!value.checking) resolve(value); });
  });
  const effects=Object.fromEntries(["setBusy","dispatch","onOpenChange","removeProject","removeProjectFromEngine","clearRepoPerformanceSnapshots",
    "clearChangesFilters","forgetChangesSnapshots","forgetReviewCachesForFolders","forgetFileSearches","forgetPrCachesForWorkspace","forgetViewedWorkspaces","forgetLastRunActions","forgetPinnedWorkspaces","forgetSectionWorkspaces",
    "clearTerminalFolders","clearChatPaneFolders","clearDashboardRepoFilter","forgetRepositoryVisibility",
    "forgetRepositoryCollapsed","commitWorkspaceDeleted","forgetAdoptedWorktree","forgetWorkspaceVisibility","clearRepoSettings","notifyProjectsChanged","notifyWorkspacesChanged",
    "dbDeleteChat","setSetting"].map(name=>[name,vi.fn()]));
  const toast={success:vi.fn(),warning:vi.fn(),error:vi.fn()};
  const workspaceDelete=vi.fn().mockResolvedValue(undefined);
  effects.dbDeleteChat.mockResolvedValue(undefined);
  effects.removeProjectFromEngine.mockResolvedValue(undefined);
  const chats = options.sibling ? [{id:"owned",folder:workspace.path+"/src"},{id:"keep",folder:sibling.path+"/src"}] : [];
  const recheck=vi.fn(async () => preview);
  const scope={...effects,repoSlug:project.repoSlug,plainFolder:false,recheck,setPreview:vi.fn(),liveWorkspaceIdForFolder,removing:{current:false},project,chats,activeChatId:"keep",newAgentFolder:null,
    projects,loadProjects:()=>projects,preview,cloud:false,owner:{team:null,bridge:null},getActiveTeamId:()=>null,
    getActiveBridge:()=>null,isRemoteDestinationValue:()=>false,folderIsOwnedByProject,folderIsWithinRoot,
    isLocalMainWorkspace:()=>false,localMainWorkspaceId:(slug:string)=>`local:${slug}`,workspaceDelete,toast};
  const run=new Function(...Object.keys(scope),`return ${code}`)(...Object.values(scope)) as ()=>Promise<void>;
  /** What leaves the list here, and what each request asks the engine to leave alone. */
  const removed=()=>effects.dispatch.mock.calls.filter(([action])=>action.type==="DELETE_CHAT").map(([action])=>action.id);
  return {run,effects,toast,workspaceDelete,projects,recheck,preview,scope,workspace,removed};
}

describe("repository removal final-save continuation",()=>{
  it("removes only the list entry for an ambiguous checkout", async () => {
    const f=await fixture({sibling:true});
    f.recheck.mockResolvedValue({ ...f.preview, workspaces:[], entryOnly:true });
    await f.run();
    expect(f.effects.removeProject).toHaveBeenCalledOnce();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
    expect(f.effects.clearTerminalFolders).not.toHaveBeenCalled();
    // Without the second argument the engine deletes no chat either.
    expect(f.effects.removeProjectFromEngine).toHaveBeenCalledExactlyOnceWith(f.scope.project);
    expect(f.removed()).toEqual([]);
  });

  it("asks again when the fresh count increases", async () => {
    const f=await fixture();
    f.recheck.mockResolvedValue({ ...f.preview, counts:new Map([[f.workspace.id, 2]]) });
    await f.run();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.scope.setPreview).toHaveBeenCalledWith(expect.objectContaining({counts:new Map([[f.workspace.id,2]])}));
    f.preview.counts = new Map([[f.workspace.id, 2]]);
    await f.run();
    expect(f.workspaceDelete).toHaveBeenCalledOnce();
  });

  it("shows a newly increased count even when three other warnings were already visible", async () => {
    const f=await fixture();
    const rows = ["a","b","c","d"].map(id => ({...f.workspace,id}));
    f.preview.workspaces = rows;
    f.preview.counts = new Map(rows.map(row => [row.id, 1]));
    f.recheck.mockResolvedValue({...f.preview, counts:new Map(f.preview.counts).set("d",2)});
    await f.run();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
    expect(f.scope.setPreview.mock.lastCall?.[0].workspaces[0].id).toBe("d");
  });

  it("does not delete from a cached preview when the engine list fails", async () => {
    const f=await fixture({offline:true});
    await f.run();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
    expect(f.toast.error).toHaveBeenCalledOnce();
  });

  it("keeps a repository when the list fails or an older engine refuses the deletion", async () => {
    const f=await fixture();
    f.recheck.mockRejectedValueOnce(new Error("no list"));
    await f.run();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
    expect(f.toast.error).toHaveBeenCalledOnce();
    f.workspaceDelete.mockRejectedValue(new Error("unsupported operation"));
    await f.run();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.toast.error).toHaveBeenCalledTimes(2);
  });

  it("keeps chats of an archived workspace nested under another project", async () => {
    const f=await fixture({sibling:true});
    f.scope.chats.push({ id:"archived", folder:"/repo/old/src" });
    f.scope.chats.push({ id:"kept", folder:"/repo/earlier-path" });
    f.recheck.mockResolvedValue({...f.preview, retainedRoots:["/repo/old"], retainedChatIds:["kept"]});
    await f.run();
    expect(f.removed()).toEqual(["owned"]);
    expect(f.effects.removeProjectFromEngine).toHaveBeenCalledExactlyOnceWith(f.scope.project, ["archived", "kept"]);
    expect(f.effects.clearTerminalFolders).toHaveBeenCalledWith(expect.anything(), f.scope.project.id, ["/repo/old"]);
  });

  it("shows a late increase before retrying and cleans up the first checkout's chats", async () => {
    const f=await fixture({sibling:true});
    const first = {...f.workspace, path:"/outside/first"};
    const second = {...f.workspace, id:"second", path:"/outside/second"};
    f.scope.chats[0].folder = first.path;
    f.preview.workspaces = [first,second];
    f.preview.counts = new Map([[first.id,0],[second.id,0]]);
    const changed = {...f.preview,workspaces:[second],counts:new Map([[second.id,1]])};
    f.recheck.mockResolvedValueOnce(f.preview).mockResolvedValue(changed);
    f.workspaceDelete.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("increased"));
    await f.run();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.scope.setPreview.mock.lastCall?.[0]).toMatchObject(changed);
    Object.assign(f.preview,changed);
    await f.run();
    expect(f.effects.removeProject).toHaveBeenCalledOnce();
    expect(f.removed()).toEqual(["owned"]);
    expect(f.workspaceDelete.mock.lastCall?.[0]).toMatchObject({ workspaceId:"second",expectedUncommitted:1 });
  });

  it("records a successful deletion before trying the next one", async () => {
    const f=await fixture();
    f.preview.workspaces.push({...f.workspace,id:"second",path:"/second"});
    f.preview.counts = new Map([...f.preview.counts, ["second", 0]]);
    let committed = false;
    f.workspaceDelete.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      committed = f.effects.commitWorkspaceDeleted.mock.calls.length === 1;
      throw new Error("failed");
    });
    await f.run();
    expect(committed).toBe(true);
    expect(f.effects.removeProject).not.toHaveBeenCalled();
  });

  it("retains another live workspace's chats and terminals at a stale path", async () => {
    const f=await fixture({sibling:true});
    const live = { ...f.workspace, id:"ws_reused", repoRoot:"/other" };
    indexWorkspaceRoots("fixture", [live], ["fixture"]);
    const terminal = useTerminalStore.getState().createSession(live.path);
    f.effects.clearTerminalFolders.mockImplementation(clearTerminalFolders);
    try {
      await f.run();
      expect(f.removed()).toEqual([]);
      // The window still shows it there, so the engine has to leave it too.
      expect(f.workspaceDelete.mock.lastCall?.[0]).toMatchObject({ keepChats: ["owned"] });
      expect(f.effects.removeProjectFromEngine.mock.lastCall?.[1]).toEqual(["owned"]);
      expect(useTerminalStore.getState().sessions.map(s => s.id)).toContain(terminal.id);
    } finally {
      indexWorkspaceRoots("fixture", [], []);
      useTerminalStore.setState(useTerminalStore.getInitialState(), true);
    }
  });

  it.each([false, true])("keeps the repository and its chats in the list when the engine cannot remove it, only its entry %s", async entryOnly => {
    const f=await fixture({sibling:true, cloudOnly:true});
    f.scope.chats.push({ id:"main", folder:"/repo/src" });
    if (entryOnly) f.recheck.mockResolvedValue({ ...f.preview, workspaces:[], entryOnly:true });
    f.effects.removeProjectFromEngine.mockRejectedValueOnce(new Error("database is locked"));
    await f.run();
    expect(f.effects.removeProject).not.toHaveBeenCalled();
    expect(f.removed()).toEqual([]);
    expect(f.effects.clearTerminalFolders).not.toHaveBeenCalled();
    expect(f.effects.onOpenChange).not.toHaveBeenCalled();
    expect(f.toast.success).not.toHaveBeenCalled();
    expect(f.toast.error).toHaveBeenCalledExactlyOnceWith("Couldn't remove Fixture");
    // The same button works once the engine can write again.
    await f.run();
    expect(f.effects.removeProject).toHaveBeenCalledOnce();
    expect(f.removed()).toEqual(entryOnly ? [] : ["owned", "main"]);
  });

  it("does not issue a Cloud delete from a Local repository", async () => {
    const f = await fixture({cloudOnly:true});
    await f.run();
    expect(f.workspaceDelete).not.toHaveBeenCalled();
  });

  it.each([undefined, "organization"])("retains the Local deletion continuation for %s", async organizationId => {
    const f=await fixture({organizationId});await f.run();
    expect(f.workspaceDelete).toHaveBeenCalledExactlyOnceWith({
      workspaceId:"ws_local", includeBranch:false, expectedRepoRoot:"/repo", expectedUncommitted:0, keepChats:[],
    });
    expect(f.effects.commitWorkspaceDeleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id:"ws_local" }));
    expect(f.effects.forgetViewedWorkspaces).toHaveBeenCalledExactlyOnceWith(["/repo"]);
    for (const forget of [f.effects.forgetLastRunActions, f.effects.forgetPinnedWorkspaces, f.effects.forgetSectionWorkspaces])
      expect(forget).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.effects.clearDashboardRepoFilter).toHaveBeenCalledOnce();
    expect(f.effects.forgetRepositoryVisibility).toHaveBeenCalledOnce();
    expect(f.effects.forgetFileSearches).toHaveBeenCalledOnce();
    expect(f.effects.removeProjectFromEngine).toHaveBeenCalledExactlyOnceWith(f.scope.project, []);
    expect(f.effects.removeProject).toHaveBeenCalledExactlyOnceWith("repository-fixture", true);
    expect(f.toast.success).toHaveBeenCalledOnce();
    expect(f.toast.error).not.toHaveBeenCalled();
  });

  it("preserves sibling chats, navigation, filters and run actions", async () => {
    const f=await fixture({sibling:true});
    await Promise.all([f.run(),f.run()]);
    expect(f.workspaceDelete).toHaveBeenCalledExactlyOnceWith({
      workspaceId:"ws_local", includeBranch:false, expectedRepoRoot:"/repo", expectedUncommitted:0, keepChats:[],
    });
    expect(f.removed()).toEqual(["owned"]);
    // One request for the folder; the engine finds its chats itself.
    expect(f.effects.dbDeleteChat).not.toHaveBeenCalled();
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
    expect(f.removed()).toEqual([]);
    expect(f.effects.commitWorkspaceDeleted).not.toHaveBeenCalled();
    expect(f.toast.error).toHaveBeenCalledOnce();
  });

  it("retains Viewed marks for a worktree whose deletion failed", async () => {
    const f = await fixture();
    f.workspaceDelete.mockRejectedValue(new Error("fixture deletion failed"));
    await f.run();
    expect(f.effects.forgetViewedWorkspaces).not.toHaveBeenCalled();
    expect(f.effects.forgetLastRunActions).not.toHaveBeenCalled();
    expect(f.toast.error).toHaveBeenCalledOnce();
  });
});
