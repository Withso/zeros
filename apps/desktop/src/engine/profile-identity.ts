import { createHash } from "node:crypto";
import path from "node:path";
import { zerosDesignWorkspacesRoot, zerosStateRoot, zerosWorkspacesRoot } from "./db/paths";
import { channel } from "./runtime";

const digest = (inputs: string[]) => createHash("sha256").update(JSON.stringify(inputs)).digest("hex");

/** Keychain identity survives device renumbering across boots. The socket
 * and the live lock must still match the exact current mount. */
export function profileIdentity(data: string, st: { dev: bigint; ino: bigint }) {
  const storage = digest([
    data, String(st.ino), channel(), process.env.ZEROS_INSTANCE ?? "",
    path.resolve(zerosStateRoot()), path.resolve(zerosWorkspacesRoot()), path.resolve(zerosDesignWorkspacesRoot()),
    path.resolve(process.env.ZEROS_USER_SETTINGS_DIR ?? zerosStateRoot()),
  ]);
  return { storage, profile: digest([storage, String(st.dev)]) };
}
