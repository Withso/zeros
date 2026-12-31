import { toast } from "@/renderer/shared/ui/primitives/elements";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";

/** On a computer from before it took files. Any other takes them later, where it isn't connected now. */
const NO_FILES = () => void toast.info(REMOTE_UNSUPPORTED_MESSAGE);

export const remoteBox = (takesFiles: boolean, page?: "create") => ({
  without: { ...(page === "create" && { mentions: true as const }), ...(!takesFiles && { files: NO_FILES }) },
  stageIntoContextGraph: takesFiles, discoverSkills: false,
});
