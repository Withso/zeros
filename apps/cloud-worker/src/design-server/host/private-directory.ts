import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A workspace's own machine has no other person's folders to keep apart from. */
export const createPrivateDirectory = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));
