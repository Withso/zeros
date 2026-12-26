import { toast } from "@/renderer/shared/ui/primitives/elements";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { NOT_CONNECTED } from "./remote-chat-words";

const refuseFiles = (why: string) => () => void toast.info(why);
/** On a computer from before it took files, and while it isn't there to take one. */
const NO_FILES = refuseFiles(REMOTE_UNSUPPORTED_MESSAGE), NO_FILES_NOW = refuseFiles(NOT_CONNECTED);

/** How a box is set up whose message goes to another computer. "@" needs that computer's answer, and it has none yet. `commands`: "/" lists what
 * the chat's agent there named. */
export const remoteBox = (takesFiles: boolean, connected: boolean, commands = false) => ({
  without: { mentions: true as const, ...(!commands && { commands: true as const }), ...(!(takesFiles && connected) && { files: takesFiles ? NO_FILES_NOW : NO_FILES }) },
  stageIntoContextGraph: takesFiles && connected, discoverSkills: false,
});
