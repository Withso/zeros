import { toast } from "@/renderer/shared/ui/primitives/elements";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";
import { NOT_CONNECTED } from "./remote-chat-words";

const refuseFiles = (why: string) => () => void toast.info(why);
/** On a computer from before it took files, and while it isn't there to take one. */
const NO_FILES = refuseFiles(REMOTE_UNSUPPORTED_MESSAGE), NO_FILES_NOW = refuseFiles(NOT_CONNECTED);

export const remoteBox = (takesFiles: boolean, connected: boolean, page?: "create") => ({
  without: { ...(page === "create" && { mentions: true as const }), ...(!(takesFiles && connected) && { files: takesFiles ? NO_FILES_NOW : NO_FILES }) },
  stageIntoContextGraph: takesFiles && connected, discoverSkills: false,
});
