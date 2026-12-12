import {slashCommandKind,type AvailableCommand} from "@zeros/protocol/agent-events";
import {isCloudWorkspace} from "../../platform/bridge/cloud-workspace-key";

/** Cloud agents expose no native Codex goals, and the embedded terminal runs a
 * Local agent binary, so a cloud workspace does not advertise either. */
export function filterCloudNativeCommands(commands:AvailableCommand[],cwd:string|null|undefined,agentId:string|null|undefined):AvailableCommand[] {
  if(!isCloudWorkspace(cwd))return commands;
  return commands.filter(command=>!(agentId==="codex"&&command.name==="goal")&&
    (command.kind==="skill"||slashCommandKind(agentId,command.name)!=="terminal"));
}
