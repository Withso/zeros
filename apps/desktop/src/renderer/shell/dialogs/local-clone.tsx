import { useEffect, useRef, useState } from "react";
import type { CloneSnapshot } from "../../../../shared/clone-progress";
import { isGitErrorShape, workspaceClone } from "../../platform/git";
import { Button } from "../../shared/ui/primitives/button";
import { toast } from "../../shared/ui/primitives/elements";
import { ProgressBar } from "../../shared/ui/primitives/progress-bar";
import { normalizeProjectRoot } from "../../state/projects-store";

const stages = {
  connecting: "Connecting",
  receiving: "Receiving files",
  unpacking: "Unpacking files",
  writing: "Writing files",
};

function size(n: number) {
  const unit = Math.max(0, Math.min(4, Math.floor(Math.log2(n) / 10)));
  return `${Number((n / 1024 ** unit).toFixed(1))} ${["B", "KB", "MB", "GB", "TB"][unit]}`;
}

function figures({ quiet, percent, bytes, speed }: CloneSnapshot) {
  if (quiet) return `No data for ${quiet} seconds. Still trying.`;
  return [
    percent !== undefined && `${percent}%`,
    bytes !== undefined && size(bytes),
    speed !== undefined && `${size(speed)}/s`,
  ].filter(Boolean).join(" · ");
}

export function CloneLine({ progress }: { progress: CloneSnapshot }) {
  const label = stages[progress.stage];
  return <div className="flex flex-col gap-2 pt-1">
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="text-fg1">{label}</span>
      <span className={progress.quiet ? "text-yellow-text" : "text-fg3 tabular-nums"}>{figures(progress)}</span>
    </div>
    <ProgressBar aria-label={label} value={progress.percent} tone={progress.quiet ? "warning" : "default"} />
  </div>;
}

interface Request {
  name: string;
  url: string;
  parentFolder: string;
  open(repoRoot: string, foreground: boolean): void;
  fail(error: unknown): Promise<void>;
}

interface Job {
  request: Request;
  id: string;
  controller: AbortController;
  state: CloneSnapshot;
  hidden: boolean;
}

function showProgress(job: Job) {
  if (job.hidden) return;
  const { request, id, state } = job;
  toast.info(`Cloning ${request.name}`, {
    id, duration: Infinity,
    description: state.stage === "receiving" ? figures(state) :
      [stages[state.stage], figures(state)].filter(Boolean).join(" · "),
    actions: <Button variant="primary" onClick={() => job.controller.abort()}>Cancel</Button>,
    onDismiss: () => { job.hidden = true; },
  });
}

type Outcome = { open(): void } | { error: unknown; retry(): void };

function showOutcome(name: string, outcome: Outcome) {
  if ("open" in outcome) {
    return toast.success(`${name} is ready`, { duration: Infinity, action: { label: "Open", onClick: outcome.open } });
  }
  const timeout = isGitErrorShape(outcome.error) && outcome.error.code === "CLONE_TIMEOUT";
  return toast.error(`Couldn’t clone ${name}`, {
    duration: Infinity, description: timeout ? "No data for 60 seconds." : undefined,
    action: { label: "Try again", onClick: outcome.retry },
  });
}

export function useLocalClone(visible: boolean, finished = showOutcome) {
  const jobs = useRef(new Map<string, Job>());
  const foreground = useRef<Job | null>(null);
  const outcomes = useRef(new Set<string | number>());
  const [progress, setProgress] = useState<CloneSnapshot | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    const active = jobs.current, messages = outcomes.current;
    return () => {
      mounted.current = false;
      for (const job of active.values()) toast.dismiss(job.id);
      for (const id of messages) toast.dismiss(id);
    };
  }, []);

  function complete(name: string, outcome: Outcome) {
    for (const id of outcomes.current) if (!toast.isShown(id)) outcomes.current.delete(id);
    outcomes.current.add(finished(name, outcome));
  }

  function hide() {
    const job = foreground.current;
    if (!job) return;
    foreground.current = null;
    setProgress(null);
    showProgress(job);
  }
  useEffect(() => { if (!visible) hide(); }, [visible]);

  function attach(job: Job) {
    foreground.current = job;
    setProgress(job.state);
  }

  async function start(request: Request, background = false) {
    if (!mounted.current || (!background && foreground.current)) return;
    const { url, parentFolder, name } = request;
    const key = JSON.stringify([normalizeProjectRoot(parentFolder), name, url]);
    const running = jobs.current.get(key);
    if (running) {
      if (!background) {
        toast.dismiss(running.id);
        running.hidden = false;
        running.request = request;
        attach(running);
      }
      return;
    }
    const job: Job = {
      request, id: crypto.randomUUID(), controller: new AbortController(),
      state: { stage: "connecting" }, hidden: false,
    };
    jobs.current.set(key, job);
    if (background) showProgress(job);
    else attach(job);
    try {
      const result = await workspaceClone({ url, parentFolder }, {
        signal: job.controller.signal,
        onProgress: state => {
          if (!mounted.current || jobs.current.get(key) !== job) return;
          job.state = state;
          if (foreground.current === job) setProgress(state);
          else showProgress(job);
        },
      });
      if (!mounted.current) return;
      if (foreground.current === job) job.request.open(result.repoRoot, true);
      else complete(name, { open: () => { if (mounted.current) job.request.open(result.repoRoot, false); } });
    } catch (error) {
      if (!mounted.current || job.controller.signal.aborted ||
          (isGitErrorShape(error) && error.code === "CLONE_CANCELLED")) return;
      if (foreground.current !== job) {
        complete(name, { error, retry: () => void start(job.request, true) });
      } else if (isGitErrorShape(error) && error.code === "CLONE_TIMEOUT") {
        toast.error("Couldn't clone repository", { description: "No data came for 60 seconds." });
      } else await job.request.fail(error);
    } finally {
      jobs.current.delete(key);
      if (foreground.current === job) {
        foreground.current = null;
        if (mounted.current) setProgress(null);
      } else if (mounted.current) toast.dismiss(job.id);
    }
  }

  return { start, progress, hide, cancel: () => foreground.current?.controller.abort() };
}
