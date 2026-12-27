import {slashCommandKind,type AvailableCommand} from "@zeros/protocol/agent-events";
import {isCloudWorkspace} from "../../platform/bridge/cloud-workspace-key";

/** Cloud agents expose no native Codex goals, the embedded terminal runs a
 * Local agent binary, and Zeros restarts Local agents only, so a cloud
 * workspace does not advertise any of them. */
export function filterCloudNativeCommands(commands:AvailableCommand[],cwd:string|null|undefined,agentId:string|null|undefined):AvailableCommand[] {
  if(!isCloudWorkspace(cwd))return commands;
  return commands.filter(command=>!command.runsIn&&!(agentId==="codex"&&command.name==="goal")&&
    (command.kind==="skill"||slashCommandKind(agentId,command.name)!=="terminal"));
}
