import {describe,expect,it} from "vitest";
import {composerCommandsFor,mergeCommands} from "@zeros/protocol/agent-events";
import {cloudWorkspaceKey} from "../../../platform/bridge/cloud-workspace-key";
import {filterCloudNativeCommands} from "../cloud-native-ui";
const cwd=cloudWorkspaceKey({organizationId:"11111111-1111-4111-8111-111111111111",workspaceId:"22222222-2222-4222-8222-222222222222"});
describe("cloud native commands",()=>{
  it("hides goals and native review in cloud while preserving Local commands",()=>{
    const commands=composerCommandsFor("codex");
    expect(filterCloudNativeCommands(commands,"/local")).toBe(commands);
    expect(filterCloudNativeCommands(commands,cwd).map(row=>row.name)).not.toEqual(expect.arrayContaining(["goal","review"]));
  });
  it.each([["Personal Local","/local"],["organization Local","/org/local"],["Cloud",cwd]])(
    "keeps discovered Codex skills and prompts in %s",
    (_placement,folder)=>{
      const projectSkill={name:"wrangler",description:"Deploy",kind:"skill"} as const;
      const agentSkill={name:"review-guide",description:"Review guide",kind:"skill"} as const;
      const prompt={name:"my-prompt",description:"Custom prompt"};
      const retired=["init","diff","plan","mention","status","skills","new"];
      const commands=filterCloudNativeCommands(composerCommandsFor("codex",mergeCommands(
        [projectSkill],
        [agentSkill,prompt,...retired.map(name=>({name,description:"Retired"}))],
      )),folder);
      expect(commands).toEqual(expect.arrayContaining([projectSkill,agentSkill,prompt]));
      for(const name of retired)expect(commands.some(command=>command.name===name)).toBe(false);
    },
  );
});
