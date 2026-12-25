import { toast } from "@/renderer/shared/ui/primitives/elements";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";

/** Files and "@" need the answer of a chat's computer, and it has none yet. */
export const NO_FILES = { mentions: true, files: () => void toast.info(REMOTE_UNSUPPORTED_MESSAGE) } as const;
/** Where a sent message is written anew: as it was typed. */
export const LETTERS_ONLY = { ...NO_FILES, commands: true } as const;
