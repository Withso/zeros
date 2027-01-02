import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { zerosDataDir } from "../../../db/paths";

/** Claude Code ends a repeating job by itself after this time. */
const JOB_LIFETIME_MS = 30 * 24 * 60 * 60_000;

// Outlives the session directory: Claude brings a repeating job back whenever
// the conversation resumes, also after Zeros was closed. A file for each
// conversation, so that one that can't be read says nothing about the others.
const folder = () => path.join(zerosDataDir(), "provider-state", "claude-stopped-jobs");
const file = (conversation: string) => path.join(folder(), `${encodeURIComponent(conversation)}.json`);
let writing: Promise<void> = Promise.resolve();

/** The stopped jobs of a conversation, or "unknown" when it has some and they can't be read. */
export async function readStoppedJobs(conversation: string): Promise<string[] | "unknown"> {
  await writing.catch(() => {});
  try {
    const ids: unknown = JSON.parse(await readFile(file(conversation), "utf8"));
    return Array.isArray(ids) && ids.every(id => typeof id === "string") ? ids : "unknown";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : "unknown";
  }
}

/** Fails when it couldn't be written. */
export function saveStoppedJobs(conversation: string, ids: string[]): Promise<void> {
  return writing = writing.catch(() => {}).then(async () => {
    const target = file(conversation), next = `${target}.${process.pid}.tmp`;
    await mkdir(folder(), { recursive: true, mode: 0o700 });
    await writeFile(next, JSON.stringify(ids), { mode: 0o600 });
    await rename(next, target);
    await removeExpired().catch(() => { /* They only take up room. */ });
  });
}

async function removeExpired(): Promise<void> {
  for (const name of await readdir(folder())) {
    const old = path.join(folder(), name);
    if ((await stat(old)).mtimeMs < Date.now() - JOB_LIFETIME_MS) await rm(old);
  }
}
