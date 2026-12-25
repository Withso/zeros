// Setting up a design system (frame Design-Simple-DS-06): the start screen
// inside the normal list, and the agent's progress section by section, read
// from what it has written so far.
import { useEffect, useSyncExternalStore } from "react";
import { Braces, Check, Component, FileText, Image, Sparkles, Stop, DesignSystemGlyph } from "./design-icons";
import { Button } from "../../shared/ui/primitives";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { useChatAgentActivity } from "../agent/sessions-store";
import { useOptionalAgentSessions } from "../agent/sessions-hooks";
import type { DesignSystemTokens } from "./design-system-files";

/** A setup run by checkout and Design directory. `id` tells this run from a
 * later one for the same folder. The chat id lands once the brief is sent.
 * A stopped run stays, hidden, until its chat is quiet: Stop can land before
 * the turn starts, and the turn is cancelled again when it does. */
interface DesignSystemSetupRun {
  id: number;
  chatId: string | null;
  /** When the brief was sent; a chat that never starts working ends the run. */
  sentAt: number | null;
  /** The chat has worked at least once, so going quiet means it finished. */
  worked: boolean;
  stopped: boolean;
}

const runs = new Map<string, DesignSystemSetupRun>();
const listeners = new Set<() => void>();
let nextRunId = 0;
const emit = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const update = (key: string, id: number, change: Partial<DesignSystemSetupRun>) => {
  const run = runs.get(key);
  if (!run || run.id !== id) return false;
  runs.set(key, { ...run, ...change });
  emit();
  return true;
};

export const designSystemSetupRuns = {
  /** Starts a run and returns its id for the calls that follow. */
  start(key: string): number {
    const id = ++nextRunId;
    runs.set(key, { id, chatId: null, sentAt: null, worked: false, stopped: false });
    emit();
    return id;
  },
  /** The brief went to this chat. False when the run is gone or replaced:
   * the caller cancels that chat, since nothing watches it. */
  sent(key: string, id: number, chatId: string): boolean {
    const run = runs.get(key);
    if (!run || run.id !== id) return false;
    update(key, id, { chatId, sentAt: Date.now() });
    return !run.stopped;
  },
  worked(key: string, id: number) {
    update(key, id, { worked: true });
  },
  stop(key: string, id: number) {
    const run = runs.get(key);
    if (!run || run.id !== id) return;
    // Before the brief is sent there is nothing to watch: sent() refuses it.
    if (run.chatId === null) this.end(key, id);
    else update(key, id, { stopped: true });
  },
  end(key: string, id: number) {
    const run = runs.get(key);
    if (run && run.id === id && runs.delete(key)) emit();
  },
  peek(key: string): DesignSystemSetupRun | null {
    return runs.get(key) ?? null;
  },
};

export function designSystemSetupKey(folder: string | null, directory: string | null): string | null {
  return folder && directory ? `${folder}\0${directory}` : null;
}

/** A sent brief whose chat has not started working within this long ended
 * without running (the agent refused it or the chat closed). A cold agent
 * start with MCP servers can take most of a minute. */
const START_GRACE_MS = 90_000;

/** The run for this folder while its chat works. The chat's activity counts
 * a question or permission prompt as working: the setup is not over. Stop
 * cancels the turn, now and again if it starts after Stop; files it already
 * wrote stay. */
export function useDesignSystemSetup(key: string | null): { running: boolean; stop: () => void } {
  const run = useSyncExternalStore(subscribe, () => (key ? runs.get(key) ?? null : null));
  const activity = useChatAgentActivity(run?.chatId ?? null);
  const sessions = useOptionalAgentSessions();
  const busy = activity !== null;
  useEffect(() => {
    if (!key || !run?.chatId) return;
    if (busy) {
      if (!run.worked) designSystemSetupRuns.worked(key, run.id);
      // A turn that starts after Stop is cancelled as it starts.
      if (run.stopped) void sessions?.cancel(run.chatId).catch(() => {});
      return;
    }
    // The turn finished: the run is over.
    if (run.worked) {
      designSystemSetupRuns.end(key, run.id);
      return;
    }
    if (run.sentAt === null) return;
    const id = window.setTimeout(() => designSystemSetupRuns.end(key, run.id), Math.max(0, run.sentAt + START_GRACE_MS - Date.now()));
    return () => window.clearTimeout(id);
  }, [busy, key, run, sessions]);
  return {
    running: run !== null && !run.stopped,
    stop: () => {
      if (!key || !run) return;
      if (run.chatId) void sessions?.cancel(run.chatId).catch(() => {});
      designSystemSetupRuns.stop(key, run.id);
    },
  };
}

export interface DesignSystemSetupStep {
  id: "colors" | "scales" | "components" | "usage" | "overview";
  label: string;
  /** What it found, or what it reads while the step waits. */
  detail: string;
  state: "done" | "working" | "waiting";
}

const counted = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** The five sections the setup fills, in the order the agent writes them.
 * A step is done once its part of the folder exists; the first open step is
 * the one being written. */
export function designSystemSetupSteps(tokens: DesignSystemTokens | null, readme: string | null): DesignSystemSetupStep[] {
  const colors = tokens?.sections.filter((section) => section.kind === "color") ?? [];
  const values = tokens?.sections.filter((section) => section.kind !== "color") ?? [];
  const colorCount = colors.reduce((sum, section) => sum + section.tokens.length, 0);
  const themes = colors.flatMap((section) => section.themes.map((theme) => theme.name));
  const valueCount = values.reduce((sum, section) => sum + section.tokens.length, 0);
  const styleCount = tokens?.typography?.styles.length ?? 0;
  const notes = tokens?.sections.reduce((sum, section) => sum + section.tokens.filter((token) => token.usage).length, 0) ?? 0;
  const components = tokens?.components.length ?? 0;
  const steps: Array<Omit<DesignSystemSetupStep, "state"> & { done: boolean }> = [
    {
      id: "colors", label: "Colors", done: colorCount > 0,
      detail: colorCount > 0
        ? [counted(colorCount, "token"), [...new Set(themes)].join(" and ")].filter(Boolean).join(", ")
        : "Token files and style sheets",
    },
    {
      id: "scales", label: "Typography, spacing, radius", done: valueCount + styleCount > 0,
      detail: valueCount + styleCount > 0
        ? [valueCount ? counted(valueCount, "token") : "", styleCount ? counted(styleCount, "type style") : ""].filter(Boolean).join(", ")
        : "Type styles and scales",
    },
    {
      id: "components", label: "Components", done: components > 0,
      detail: components > 0 ? counted(components, "component") : "UI components and their variants",
    },
    {
      id: "usage", label: "Usage notes", done: notes > 0,
      detail: notes > 0 ? counted(notes, "note") : "One note per token and component",
    },
    {
      id: "overview", label: "Overview", done: readme !== null,
      detail: readme !== null ? "README.md" : "Principles and rules already in the repo",
    },
  ];
  const working = steps.findIndex((step) => !step.done);
  return steps.map(({ done, ...step }, index) => ({ ...step, state: done ? "done" : index === working ? "working" : "waiting" }));
}

/** State 1: nothing set up yet. */
export function DesignSystemSetupStart({ directory, active, starting, onSetUp, onStartBlank }: {
  directory: string;
  active: boolean;
  /** Start blank is writing the first file. */
  starting: boolean;
  onSetUp: () => void;
  onStartBlank: () => void;
}) {
  const reads: Array<[typeof Braces, string]> = [
    [Braces, "Token files and style sheets"],
    [Component, "UI components and their variants"],
    [Image, "Logos and icons"],
    [FileText, "Design docs and rules already in the repo"],
  ];
  return (
    <div data-design-system-setup="start" className="flex min-h-full flex-col items-center justify-center gap-6 px-6 py-10">
      <div className="flex flex-col items-center gap-3">
        <DesignSystemGlyph className="text-fg3 size-6" strokeWidth={1.5} aria-hidden />
        <p className="text-fg2 m-0 text-sm">No design system yet.</p>
        <div className="flex items-center gap-2">
          <Button variant="primary" disabled={!active || starting} onClick={onSetUp}>
            <Sparkles aria-hidden />Set up from this repo
          </Button>
          <Button variant="secondary" disabled={!active} loading={starting} onClick={onStartBlank}>Start blank</Button>
        </div>
      </div>
      <section aria-label="The agent reads" className="border-border1 bg-bg2 flex w-full max-w-80 flex-col gap-2 rounded-lg border p-3">
        <h2 className="text-fg3 m-0 text-xs font-normal">The agent reads</h2>
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {reads.map(([Icon, label]) => (
            <li key={label} className="text-fg2 flex items-center gap-2 text-xs">
              <Icon className="text-fg3 size-3.5 shrink-0" aria-hidden />{label}
            </li>
          ))}
        </ul>
        <p className="text-fg3 m-0 pt-1 text-xs leading-4.5">
          It writes tokens, components and usage notes into <code className="text-fg2 font-mono text-3xxs">{directory}/design-system/</code>. Nothing in your code changes.
        </p>
      </section>
    </div>
  );
}

/** State 2: the agent is setting up; each section shows what it found. */
export function DesignSystemSetupProgress({ steps, active, onStop }: {
  steps: readonly DesignSystemSetupStep[];
  active: boolean;
  onStop: () => void;
}) {
  return (
    <div className="p-6">
      <section data-design-system-setup="progress" aria-label="Setting up from this repo" className="border-border1 bg-bg2 rounded-lg border">
        <div className="flex items-center gap-2 py-2.5 pr-2.5 pl-4">
          <h2 className="text-fg1 m-0 min-w-0 flex-1 text-sm font-medium">Setting up from this repo</h2>
          <Button variant="secondary" disabled={!active} onClick={onStop} data-design-system-setup-stop="">
            <Stop aria-hidden />Stop
          </Button>
        </div>
        <ol className="m-0 list-none p-0">
          {steps.map((step) => (
            <li
              key={step.id}
              data-design-system-setup-step={step.id}
              data-state={step.state}
              className="border-border1 flex min-h-9 items-center gap-2.5 border-t px-4 py-2 text-xs"
            >
              {step.state === "done" ? (
                <Check className="text-fg2 size-3.5 shrink-0" aria-label="Done" />
              ) : step.state === "working" ? (
                <span className="flex size-3.5 shrink-0 items-center justify-center" role="img" aria-label="Writing"><ZerosSpinner size={14} /></span>
              ) : (
                <span className="border-border2 size-3.5 shrink-0 rounded-full border border-dashed" aria-label="Waiting" role="img" />
              )}
              <span className={step.state === "waiting" ? "text-fg3" : "text-fg1"}>{step.label}</span>
              <span className="text-fg3 min-w-0 truncate">{step.detail}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
