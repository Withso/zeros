import {describe,expect,it} from "vitest";
import {composerCommandsFor,mergeCommands,type AvailableCommand} from "@zeros/protocol/agent-events";
import {cloudWorkspaceKey} from "../../../platform/bridge/cloud-workspace-key";
import {filterCloudNativeCommands} from "../cloud-native-ui";
const cwd=cloudWorkspaceKey({organizationId:"11111111-1111-4111-8111-111111111111",workspaceId:"22222222-2222-4222-8222-222222222222"});
describe("cloud native commands",()=>{
  it("hides Codex goals in cloud, keeps native review, and leaves Local unchanged",()=>{
    const commands=composerCommandsFor("codex");
    expect(filterCloudNativeCommands(commands,"/local","codex")).toBe(commands);
    const names=filterCloudNativeCommands(commands,cwd,"codex").map(row=>row.name);
    expect(names).not.toContain("goal");
    expect(names).toContain("review");
  });
  it("lists Claude's discovered commands in cloud but hides terminal-only ones",()=>{
    const discovered=[
      {name:"foo",description:"Custom",kind:"command"},
      {name:"plugin:lint",description:"Plugin",kind:"command"},
      {name:"mcp",description:"Manage MCP servers",kind:"command"},
      {name:"permissions",description:"Edit permissions",kind:"command"},
      {name:"memory",description:"Memory skill",kind:"skill"},
    ] as const;
    const commands=composerCommandsFor("claude",mergeCommands(discovered));
    const local=filterCloudNativeCommands(commands,"/local","claude");
    expect(local).toBe(commands);
    expect(local.map(row=>row.name)).toEqual(expect.arrayContaining(["agents","mcp","permissions"]));
    const cloud=filterCloudNativeCommands(commands,cwd,"claude");
    expect(cloud.map(row=>row.name)).toEqual(expect.arrayContaining(["foo","plugin:lint","review","compact"]));
    for(const name of ["agents","mcp","permissions"])expect(cloud.some(row=>row.name===name)).toBe(false);
    expect(cloud).toContainEqual({name:"memory",description:"Memory skill",kind:"skill"});
  });
  it("hides Zeros' own restart in cloud, and keeps one the person added",()=>{
    const names=(commands:AvailableCommand[],folder:string)=>filterCloudNativeCommands(composerCommandsFor("claude",commands),folder,"claude").map(row=>row.name);
    expect(names([],"/local")).toContain("restart");
    expect(names([],cwd)).not.toContain("restart");
    expect(names([{name:"restart",description:"Restart the dev server",kind:"command"}],cwd)).toContain("restart");
  });
  it.each([["Personal Local","/local"],["organization Local","/org/local"],["Cloud",cwd]])(
    "keeps discovered Codex skills and prompts in %s",
    (_placement,folder)=>{
      const projectSkill={name:"wrangler",description:"Deploy",kind:"skill"} as const;
      const agentSkill={name:"review-guide",description:"Review guide",kind:"skill"} as const;
      const retired=["init","diff","plan","mention","status","skills","new"];
      const custom=retired.map((name,index)=>({name,description:`Custom ${name}`,kind:index%2 ? "command" as const : "skill" as const}));
      const commands=filterCloudNativeCommands(composerCommandsFor("codex",mergeCommands(
        [projectSkill],
        [agentSkill,...custom],
      )),folder,"codex");
      expect(commands).toEqual(expect.arrayContaining([projectSkill,agentSkill,...custom]));
      const floor=composerCommandsFor("codex");
      for(const name of retired)expect(floor.some(command=>command.name===name)).toBe(false);
    },
  );
});
