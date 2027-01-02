import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { zerosDataDir } from "../../../db/paths";

/** Claude Code ends a repeating job by itself after this time. */
const JOB_LIFETIME_MS = 30 * 24 * 60 * 60_000;
type Saved = Record<string, { at: number; ids: string[] }>;

// Outlives the session directory: Claude brings a repeating job back whenever
// the conversation resumes, also after Zeros was closed.
const file = () => path.join(zerosDataDir(), "provider-state", "claude-stopped-jobs.json");
let writing: Promise<void> = Promise.resolve();

async function read(): Promise<Saved> {
  try {
    const saved = JSON.parse(await readFile(file(), "utf8")) as Saved;
    return Object.fromEntries(Object.entries(saved).filter(([, job]) =>
      Array.isArray(job?.ids) && job.ids.every(id => typeof id === "string") && job.at > Date.now() - JOB_LIFETIME_MS));
  } catch { return {}; }
}

export async function readStoppedJobs(conversation: string): Promise<string[]> {
  await writing;
  return (await read())[conversation]?.ids ?? [];
}

export function saveStoppedJobs(conversation: string, ids: string[]): void {
  writing = writing.then(async () => {
    const saved = { ...await read(), [conversation]: { at: Date.now(), ids } }, target = file(), next = `${target}.${process.pid}.tmp`;
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await writeFile(next, JSON.stringify(saved), { mode: 0o600 });
    await rename(next, target);
  }).catch(() => { /* Without it only a repeating job of a resumed conversation runs again. */ });
}
