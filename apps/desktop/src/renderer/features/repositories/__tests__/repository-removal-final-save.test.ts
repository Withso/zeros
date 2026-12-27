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

function fixture(result:unknown){
  const project={id:"repository-fixture",repoRoot:"/repo",repoSlug:"fixture",name:"Fixture"};
  const workspace={id:"cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",path:"/repo/worktree",branch:"work"};
  const effects=Object.fromEntries(["setBusy","dispatch","onOpenChange","removeProject","clearRepoPerformanceSnapshots",
    "clearChangesFilters","forgetChangesSnapshots","forgetReviewCachesForFolders","forgetFileSearches","forgetPrCachesForWorkspace","forgetViewedWorkspaces","forgetLastRunActions","forgetPinnedWorkspaces","forgetSectionWorkspaces",
    "clearTerminalFolders","clearChatPaneFolders","clearDashboardRepoFilter","forgetRepositoryVisibility",
    "forgetRepositoryCollapsed","forgetWorkspacesFor","clearRepoSettings","notifyProjectsChanged","notifyWorkspacesChanged",
    "dbDeleteChat","setSetting"].map(name=>[name,vi.fn()]));
  const toast={success:vi.fn(),warning:vi.fn(),error:vi.fn()};
  const workspaceDelete=vi.fn().mockResolvedValue(result);
  const scope={...effects,busy:false,project,chats:[],activeChatId:null,newAgentFolder:null,
    projects:[project,{id:"other",repoRoot:"/other"}],peekWorkspacesFor:()=>[workspace],workspaceList:async()=>[workspace],
    folderIsOwnedByProject:()=>true,isLocalMainWorkspace:()=>false,localMainWorkspaceId:(slug:string)=>`local:${slug}`,workspaceDelete,
    toast,isGitErrorShape:()=>false,console:{warn:vi.fn(),error:vi.fn()}};
  const run=new Function(...Object.keys(scope),`return ${code}`)(...Object.values(scope)) as ()=>Promise<void>;
  return {run,effects,toast,workspaceDelete};
}

describe("repository removal final-save continuation",()=>{
  it("retains the completed Local/organization-local deletion continuation",async()=>{
    const f=fixture(undefined);await f.run();
    expect(f.workspaceDelete).toHaveBeenCalledOnce();
    expect(f.effects.forgetViewedWorkspaces).toHaveBeenCalledExactlyOnceWith([
      "/repo", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    ]);
    expect(f.effects.forgetLastRunActions).toHaveBeenCalledExactlyOnceWith([
      "local:fixture", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
    ]);
    for (const forget of [f.effects.forgetPinnedWorkspaces, f.effects.forgetSectionWorkspaces])
      expect(forget).toHaveBeenCalledExactlyOnceWith([
        "local:fixture", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222",
      ]);
    expect(f.effects.forgetFileSearches).toHaveBeenCalledOnce();
    expect(f.effects.removeProject).toHaveBeenCalledExactlyOnceWith("repository-fixture");
    expect(f.toast.success).toHaveBeenCalledOnce();
    expect(f.toast.error).not.toHaveBeenCalled();
  });

  it("clears the repository's terminals and panel layouts through the removal handler", async () => {
    const f = fixture(undefined);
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
      );
      expect(useTerminalStore.getState().sessions.map(({ id }) => id)).toEqual([unrelated.id]);
      expect([...useTerminalPanelLayoutStore.getState().layouts.keys()]).toEqual([unrelated.folder]);
    } finally {
      useTerminalStore.setState(useTerminalStore.getInitialState(), true);
      useTerminalPanelLayoutStore.setState(useTerminalPanelLayoutStore.getInitialState(), true);
    }
  });

  it("retains Viewed marks for a worktree whose deletion failed", async () => {
    const f = fixture(undefined);
    f.workspaceDelete.mockRejectedValue(new Error("fixture deletion failed"));
    await f.run();
    expect(f.effects.forgetViewedWorkspaces).toHaveBeenCalledExactlyOnceWith(["/repo"]);
    expect(f.effects.forgetLastRunActions).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.effects.forgetPinnedWorkspaces).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.effects.forgetSectionWorkspaces).toHaveBeenCalledExactlyOnceWith(["local:fixture"]);
    expect(f.toast.warning).toHaveBeenCalledOnce();
  });
});
