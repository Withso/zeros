import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import type { PowerMonitor, WebContents } from "electron";
import { NativeCommandError } from "@zeros/protocol/native-error";
import { cloneRepo } from "../../../src/engine/git";
import { cloneDestination, type CloneRepoOptions } from "../../../src/engine/git/init-clone";
import { CloneProgress } from "../../../src/engine/git/clone-progress";
import { recoverClones } from "../../../src/engine/git/clone-staging";
import { holdQuitFor } from "../../quit-barrier";

interface Job {
  id: string;
  detach(): void;
  progress: CloneProgress;
  sender: WebContents;
  options: CloneRepoOptions;
  key?: string;
  result: ReturnType<typeof cloneRepo>;
}
const requests = new Map<string, Job>();
const recent = new Map<string, Job>();
const destinations = new Map<string, Job>();
let records: string | undefined;
let quitting = false;

export function installLocalClones(directory: string, power: PowerMonitor) {
  records = directory;
  recent.clear();
  void recoverClones(directory);
  power.on("suspend", () => { for (const job of requests.values()) job.progress.suspend(); });
  power.on("resume", () => { for (const job of requests.values()) job.progress.resume(); });
  holdQuitFor(async () => {
    quitting = true;
    const active = [...requests.values()];
    for (const job of active) job.progress.controller.abort();
    await Promise.race([
      Promise.allSettled(active.map(job => job.result)),
      new Promise(resolve => setTimeout(resolve, 5500).unref()),
    ]);
  }, () => { quitting = false; });
}

export function cancelLocalClone(id: string, sender: WebContents) {
  const job = requests.get(id);
  if (job?.id === id && job.sender === sender) job.progress.controller.abort();
}

function canResume(job: Job, sender: WebContents) {
  return (job.sender === sender || job.sender.isDestroyed()) &&
    !job.progress.controller.signal.aborted && !/[?#]|^https?:\/\/[^/]*@/i.test(job.options.url);
}

export function listLocalClones(sender: WebContents) {
  return [...requests, ...recent].flatMap(([resumeId, job]) =>
    job.id === resumeId && canResume(job, sender) ? [{ ...job.options, resumeId }] : []);
}

export function forgetLocalClone(id: string, sender: WebContents) {
  if (recent.get(id)?.sender === sender) recent.delete(id);
}

function report(job: Job) {
  if (!job.sender.isDestroyed()) {
    job.sender.send("zeros:event", { name: "workspace-clone-progress", payload: { id: job.id, progress: job.progress.current } });
  }
}

export async function localClone(id: string, sender: WebContents, options: CloneRepoOptions, resumeId?: string) {
  if (quitting || requests.has(id)) throw new NativeCommandError("Could not clone repository.", "CLONE_CANCELLED");
  const target = cloneDestination(options);
  const progress = new CloneProgress(() => report(job));
  let detach!: () => void;
  const detached = new Promise<never>((_, reject) => {
    detach = () => reject(new NativeCommandError("Could not clone repository.", "CLONE_CANCELLED"));
  });
  function join(running: Job) {
    progress.dispose();
    running.detach();
    recent.delete(running.id);
    Object.assign(running, { id, sender, detach });
    requests.set(id, running);
    report(running);
    return running.result;
  }
  async function start() {
    if (resumeId) {
      const existing = requests.get(resumeId) ?? recent.get(resumeId);
      if (!existing || existing.id !== resumeId || !canResume(existing, sender)) {
        throw new NativeCommandError("Could not clone repository.", "CLONE_CANCELLED");
      }
      return join(existing);
    }
    await mkdir(options.parentFolder, { recursive: true });
    const parent = await realpath(options.parentFolder);
    progress.controller.signal.throwIfAborted();
    const key = path.join(parent, path.basename(target));
    const running = destinations.get(key);
    if (running) {
      if (running.options.url !== options.url) {
        throw new NativeCommandError("Could not clone repository.", "GIT_COMMAND_FAILED");
      }
      return join(running);
    }
    for (const [pastId, past] of recent) if (past.key === key) recent.delete(pastId);
    job.key = key;
    destinations.set(key, job);
    try {
      return await cloneRepo(options, progress, records);
    } finally {
      destinations.delete(key);
    }
  }
  const job: Job = { id, detach, progress, sender, options, result: Promise.resolve().then(start).finally(() => progress.dispose()) };
  requests.set(id, job);
  try {
    return await Promise.race([job.result, detached]);
  } catch (error) {
    const active = requests.get(id)!.progress;
    if (active.controller.signal.aborted) {
      throw new NativeCommandError("Could not clone repository.", "CLONE_CANCELLED");
    }
    throw error;
  } finally {
    const current = requests.get(id)!;
    requests.delete(id);
    if (current.id === id && current.key && canResume(current, sender)) {
      recent.set(id, current);
      if (recent.size > 32) recent.delete(recent.keys().next().value!);
    }
  }
}
