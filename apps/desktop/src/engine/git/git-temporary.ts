import { open, rm } from "node:fs/promises";
import { createPrivateDirectory } from "../env/private-directory";

/** Indexes, patches and files that Git writes and Zeros reads back, or the other way round. */
export async function createGitTemporaryDirectory(prefix: string): Promise<string> {
  return createPrivateDirectory(prefix);
}

export async function writeGitTemporaryFile(
  destination: string,
  contents: string | Uint8Array | AsyncIterable<Uint8Array>,
): Promise<void> {
  // Exclusive creation refuses existing files/symlinks. Git uses this exact
  // descriptor without transferring checkout ownership.
  const handle = await open(destination, "wx", 0o600);
  try {
    if (typeof contents === "string" || contents instanceof Uint8Array) {
      await handle.writeFile(contents);
    } else {
      for await (const chunk of contents) await handle.writeFile(chunk);
    }
  } catch (error) {
    await rm(destination, { force: true }).catch(() => {});
    throw error;
  } finally {
    await handle.close();
  }
}

export async function copyGitTemporaryFile(source: string, destination: string): Promise<void> {
  // Opening first pins the complete old/new index through Git's atomic rename.
  // Stream it to bound memory for large repositories.
  const input = await open(source, "r");
  try {
    await writeGitTemporaryFile(destination, input.createReadStream({ autoClose: false }));
  } finally {
    await input.close();
  }
}
