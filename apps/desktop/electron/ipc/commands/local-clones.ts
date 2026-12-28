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
  progress: CloneProgress;
  sender: WebContents;
  url: string;
  result: ReturnType<typeof cloneRepo>;
}
const requests = new Map<string, Job>();
const destinations = new Map<string, Job>();
let records: string | undefined;
let quitting = false;

export function installLocalClones(directory: string, power: PowerMonitor) {
  records = directory;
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
  if (job && job.sender === sender) job.progress.controller.abort();
}

function report(id: string, job: Job) {
  if (!job.sender.isDestroyed()) {
    job.sender.send("zeros:event", { name: "workspace-clone-progress", payload: { id, progress: job.progress.current } });
  }
}

export async function localClone(id: string, sender: WebContents, options: CloneRepoOptions) {
  if (quitting || requests.has(id)) throw new NativeCommandError("Could not clone repository.", "CLONE_CANCELLED");
  const target = cloneDestination(options);
  const progress = new CloneProgress(() => {
    for (const [key, job] of requests) if (job.progress === progress) report(key, job);
  });
  async function start() {
    await mkdir(options.parentFolder, { recursive: true });
    const parent = await realpath(options.parentFolder);
    progress.controller.signal.throwIfAborted();
    const key = path.join(parent, path.basename(target));
    const running = destinations.get(key);
    if (running) {
      if (running.sender !== sender || running.url !== options.url) {
        throw new NativeCommandError("Could not clone repository.", "GIT_COMMAND_FAILED");
      }
      progress.dispose();
      requests.set(id, running);
      report(id, running);
      return running.result;
    }
    destinations.set(key, job);
    try {
      return await cloneRepo(options, progress, records);
    } finally {
      destinations.delete(key);
    }
  }
  const job: Job = { progress, sender, url: options.url, result: start() };
  requests.set(id, job);
  try {
    return await job.result;
  } catch (error) {
    const active = requests.get(id)!.progress;
    if (active.controller.signal.aborted) {
      throw new NativeCommandError("Could not clone repository.", active.timedOut ? "CLONE_TIMEOUT" : "CLONE_CANCELLED");
    }
    throw error;
  } finally {
    progress.dispose();
    requests.delete(id);
  }
}
