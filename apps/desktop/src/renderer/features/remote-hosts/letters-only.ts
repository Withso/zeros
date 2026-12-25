import { toast } from "@/renderer/shared/ui/primitives/elements";
import { REMOTE_UNSUPPORTED_MESSAGE } from "../../platform/bridge/remote-unavailable";

/** Files, "/" and "@" need the answer of a chat's computer, and it has none yet. */
export const LETTERS_ONLY = { onFiles: () => void toast.info(REMOTE_UNSUPPORTED_MESSAGE) };
