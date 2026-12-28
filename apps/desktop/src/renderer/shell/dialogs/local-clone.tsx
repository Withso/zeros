import { useEffect, useRef, useState } from "react";
import type { CloneSnapshot } from "../../../../shared/clone-progress";
import { forgetWorkspaceClone, isGitErrorShape, workspaceClone } from "../../platform/git";
import { openGithubSettings } from "../../features/settings/use-open-github-settings";
import { cloneErrorGuidance } from "./clone-error-guidance";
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
      <span className="text-fg3 tabular-nums">{figures(progress)}</span>
    </div>
    <ProgressBar aria-label={label} value={progress.percent} tone={progress.quiet ? "warning" : "default"} />
  </div>;
}

interface Request {
  name: string;
  url: string;
  parentFolder: string;
  open(repoRoot: string, foreground: boolean, originUrl: string): void;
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

type Outcome = { open(): void } | { error: unknown; retry(url?: string): void };

function showOutcome(name: string, outcome: Outcome, url: string, onDismiss: () => void) {
  const action = (label: string, run: () => void) => ({ label, onClick: () => { onDismiss(); run(); } });
  if ("open" in outcome) {
    return toast.success(`${name} is ready`, { duration: Infinity, onDismiss, action: action("Open", outcome.open) });
  }
  const guidance = cloneErrorGuidance(outcome.error, "local", url);
  const fix = guidance?.fix;
  return toast.error(`Couldn’t clone ${name}`, {
    duration: Infinity, onDismiss, description: guidance?.description,
    action: fix?.kind === "open-github-settings" ? action("Open GitHub settings", openGithubSettings)
      : fix?.kind === "use-https" ? action("Use HTTPS instead", () => outcome.retry(fix.url))
      : action("Try again", () => outcome.retry()),
  });
}

export function useLocalClone(visible: boolean, finished?: (name: string, outcome: Outcome) => string | number) {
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

  function complete({ id: jobId, request: { name, url } }: Job, outcome: Outcome) {
    for (const id of outcomes.current) if (!toast.isShown(id)) outcomes.current.delete(id);
    outcomes.current.add(finished ? finished(name, outcome) : showOutcome(name, outcome, url, () => forgetWorkspaceClone(jobId)));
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

  async function start(request: Request, background = false, resumeId?: string) {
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
      const result = await workspaceClone({ url, parentFolder, ...(resumeId && { resumeId }) }, {
        id: job.id,
        signal: job.controller.signal,
        onProgress: state => {
          if (!mounted.current || jobs.current.get(key) !== job) return;
          job.state = state;
          if (foreground.current === job) setProgress(state);
          else showProgress(job);
        },
      });
      if (!mounted.current) return;
      if (foreground.current === job) job.request.open(result.repoRoot, true, job.request.url);
      else complete(job, { open: () => { if (mounted.current) job.request.open(result.repoRoot, false, job.request.url); } });
    } catch (error) {
      if (!mounted.current || job.controller.signal.aborted ||
          (isGitErrorShape(error) && error.code === "CLONE_CANCELLED")) return;
      if (foreground.current !== job) {
        complete(job, { error, retry: (url = job.request.url) => void start({ ...job.request, url }, true) });
      } else await job.request.fail(error);
    } finally {
      jobs.current.delete(key);
      if (foreground.current === job) {
        foreground.current = null;
        if (mounted.current) {
          forgetWorkspaceClone(job.id);
          setProgress(null);
        }
      } else if (mounted.current) toast.dismiss(job.id);
    }
  }

  return { start, progress, hide, cancel: () => foreground.current?.controller.abort() };
}
