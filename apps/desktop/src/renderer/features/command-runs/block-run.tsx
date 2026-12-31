import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { ArrowUpRight, Check, CircleStop, CircleX, Laptop, Play, Square, X } from "lucide-react";
import { IconButton, Tooltip } from "@/renderer/shared/ui/primitives";
import { ContextMenu, ContextMenuContent, ContextMenuItem } from "@/renderer/shared/ui/primitives/context-menu";
import { ZerosSpinner } from "@/renderer/shared/ui/loading";
import { createMenuAnchor, type MenuAnchor } from "@/renderer/shared/ui/menu-anchor";
import { displayFolderPath } from "../../shell/conversation/local-workspace-details";
import { watchCloudTerminalView } from "../../platform/bridge/direct-terminals";
import { watchRemoteCommand } from "../../platform/bridge/pty-bridge";
import { BLOCK_RESIZED_EVENT } from "../agent/renderers/use-text-reveal";
import { commandOf } from "./command-block";
import { commandBlockKey, isActiveRun, isUnstartedRun, type CommandPlace, type CommandRun } from "./command-runs";
import { openRunTerminal } from "./open-run";
import { RunOutput, WaitingForOutput } from "./run-output";
import { runSize } from "./run-size";
import { commandRuns } from "./runs";
import { useRunOffer, type RunOffer } from "./use-run-offer";

/** The text whose code blocks can run: a reply in a chat, or a file's preview. `active`: it is on the screen. */
export interface RunnableText { source: string; part: string; folder: string; at?: number; active: boolean; /** When it last changed, for one that can. */ changedAt?: () => number }
export interface BlockRun { button: ReactNode; box: ReactNode; /** Its bar stays while the command runs. */ active: boolean }

const noRun = () => undefined;
/** A press this soon after a command ended was meant for Stop, and one this soon after its text changed for what stood there. */
const LATE_MS = 500;

/** Run for one code block. Null for a block that isn't a command, and where this person can't run one. */
export function useBlockRun(text: RunnableText | undefined, { code, lang, open, index }: { code: string; lang: string; open?: boolean; index: number }): BlockRun | null {
  const runnable = !!text, command = useMemo(() => runnable ? commandOf({ code, lang, open }) : null, [runnable, code, lang, open]);
  const { source = "", part = "" } = text ?? {};
  const block = useMemo(() => command === null ? null : { source, part, index, text: command }, [source, part, index, command]);
  const key = useMemo(() => block && commandBlockKey(block), [block]);
  const run = useSyncExternalStore(
    useCallback((listener: () => void) => key ? commandRuns.subscribe(key, listener) : () => {}, [key]),
    () => key ? commandRuns.get(key) : undefined, noRun);
  const offer = useRunOffer(block && text ? text.folder : null);
  if (!block || !key || !text || (!offer && !run)) return null;
  const start = (place: CommandPlace, from: HTMLElement, asleep?: true) =>
    commandRuns.start(block, place, runSize(from.closest(".zeros-md-codeblock")?.getBoundingClientRect().width ?? 0), { at: text.at, asleep });
  const active = !!run && isActiveRun(run);
  return {
    active,
    button: (offer || active) && <RunButton offer={offer} run={active ? run : undefined} command={block.text} changedAt={text.changedAt} onRun={start} />,
    box: run && <RunBox key={run.id} run={run} onScreen={text.active} />,
  };
}

/** Run, and Stop while it runs: one button, so that it keeps the focus. */
function RunButton({ offer, run, command, changedAt, onRun }: { offer: RunOffer | null; run?: CommandRun; command: string; changedAt?: () => number; onRun: (place: CommandPlace, from: HTMLElement, asleep?: true) => void }) {
  const here = run ? undefined : offer?.here, label = run ? "Stop" : offer!.label, off = run ? undefined : offer!.off;
  const button = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null), [cut, setCut] = useState(false);
  const openMenu = (event: MouseEvent | KeyboardEvent, point?: { x: number; y: number }) => {
    if (!here) return;
    event.preventDefault();
    event.stopPropagation();
    if (meaning() !== "nothing") setMenu(createMenuAnchor(button.current!, point));
  };
  useLayoutEffect(() => () => setMenu(null), [command]);
  // A command can end by itself under the pointer, and a file can change. What the button was when it went down counts.
  const runId = run?.id, ended = useRef(-Infinity), pressed = useRef<{ pointer?: string; key?: string }>({});
  const meaning = () => runId ?? (performance.now() - Math.max(ended.current, changedAt?.() ?? -Infinity) < LATE_MS ? "nothing" : `start ${command}`);
  useLayoutEffect(() => runId ? () => { ended.current = performance.now(); } : undefined, [runId]);
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    const by = event.detail ? "pointer" : "key", now = meaning(), meant = pressed.current[by] ?? now;
    pressed.current = {};
    // The second click of a double click belongs to the first.
    if (event.detail > 1 || off || meant !== now || now === "nothing") return;
    if (run) commandRuns.stop(run.key);
    else onRun(offer!.place, event.currentTarget, offer!.asleep);
  };
  const press = (event: KeyboardEvent) => {
    if (event.repeat) return event.preventDefault();
    if (event.key === "Enter" || event.key === " ") pressed.current.key = meaning();
    if (event.key === "ArrowDown" || event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openMenu(event);
  };
  // The bar covers the end of a long line, and a narrow block cuts it.
  const look = (open: boolean) => { if (open) setCut([...button.current?.closest(".zeros-md-codeblock")?.querySelectorAll("*") ?? []].some(part => part.scrollWidth > part.clientWidth + 1 && getComputedStyle(part).overflowX === "auto")); };
  const whole = cut && !run;
  return (
    <>
      <Tooltip disabled={!!menu} onOpenChange={look} className={whole ? "flex-col items-start" : undefined}
        label={<><span>{off ?? label}</span>{whole && <code className="text-fg2 line-clamp-16 max-w-full font-code whitespace-pre-wrap wrap-anywhere">{command}</code>}</>}>
        <IconButton ref={button} label={label} aria-disabled={off || run?.phase === "stopping" ? true : undefined} aria-haspopup={here ? "menu" : undefined} aria-expanded={here ? !!menu : undefined}
          onPointerDown={() => { pressed.current.pointer = meaning(); }} onClick={click} onContextMenu={event => openMenu(event, { x: event.clientX, y: event.clientY })} onKeyDown={press}>
          {run ? <Square aria-hidden /> : <Play aria-hidden />}
        </IconButton>
      </Tooltip>
      {here && (
        <ContextMenu open={!!menu} anchor={menu ?? undefined} onOpenChange={open => { if (!open) setMenu(null); }}>
          <ContextMenuContent aria-label={label}>
            <ContextMenuItem onSelect={() => { setMenu(null); if (button.current) onRun(here, button.current); }}>
              <Laptop aria-hidden />
              <span>Run locally</span>
              <span className="text-fg3 ml-auto min-w-0 truncate pl-4">{displayFolderPath(here.cwd)}</span>
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    </>
  );
}

function status({ phase, end, here, away, message }: CommandRun): { words: string; mark?: ReactNode } {
  const good = <Check className="text-green-text" aria-hidden />, bad = <CircleX className="text-red-text" aria-hidden />, over = <CircleStop className="text-fg3" aria-hidden />;
  const where = here ? " on this Mac" : "";
  if (phase === "failed") return { words: message ?? "Couldn't run the command", mark: bad };
  if (phase === "lost") return { words: "Ended without an exit code", mark: over };
  if (end?.stopped) return { words: end.stopped === "unattended" ? "Stopped after 24 hours" : "Stopped", mark: over };
  if (end) return end.exitCode === null ? { words: "Ended without an exit code", mark: over } : { words: `Exited with code ${end.exitCode}${where}`, mark: end.exitCode ? bad : good };
  if (away) return { words: "Reconnecting…" };
  return { words: phase === "waiting" ? "Waiting for workspace" : phase === "stopping" ? "Stopping…" : `Running${where}…` };
}

function RunBox({ run, onScreen }: { run: CommandRun; onScreen: boolean }) {
  const box = useRef<HTMLDivElement>(null), [near, setNear] = useState(false);
  useEffect(() => {
    const at = box.current!;
    const seen = new IntersectionObserver(entries => setNear(entries.at(-1)!.isIntersecting), { rootMargin: "300px" });
    // A reply that is still being written shows as much as it has room for.
    const grown = new ResizeObserver(() => at.dispatchEvent(new Event(BLOCK_RESIZED_EVENT, { bubbles: true })));
    seen.observe(at);
    grown.observe(at);
    return () => { seen.disconnect(); grown.disconnect(); };
  }, []);
  const { key, sessionId, cwd, printed, phase } = run, active = isActiveRun(run), heard = active || isUnstartedRun(run), shown = near && onScreen;
  useEffect(() => sessionId && heard ? watchRemoteCommand(sessionId, shown) : undefined, [sessionId, heard, shown]);
  // Main renews a cloud workspace's direct terminal grant only while a view of it is shown.
  useEffect(() => heard ? watchCloudTerminalView(cwd, shown) : undefined, [cwd, heard, shown]);
  const { words, mark } = status(run), output = commandRuns.output(key), started = !!sessionId && phase !== "starting";
  return (
    <div ref={box} data-command-run={phase} data-find-skip="" className="zeros-md-command-run border-border2 bg-bg1 overflow-hidden rounded-lg border select-none">
      <div className="text-fg2 flex h-8 items-center gap-2 pr-1.5 pl-4 text-xs [&>svg]:size-3.5 [&>svg]:shrink-0">
        {mark ?? <span aria-hidden className="flex"><ZerosSpinner size={14} /></span>}
        <span role="status" className="min-w-0 flex-1 truncate">{words}</span>
        {started && <Tooltip label="Open terminal"><IconButton label="Open terminal" onClick={() => openRunTerminal(key)}><ArrowUpRight aria-hidden /></IconButton></Tooltip>}
        {!active && <IconButton label="Close" onClick={() => commandRuns.close(key)}><X aria-hidden /></IconButton>}
      </div>
      {printed && output ? shown ? <RunOutput run={run} output={output} />
        : !!output.height && <div className="border-border2 border-t py-2"><div style={{ height: output.height }} /></div>
        : active && phase !== "waiting" && <div className="border-border2 border-t"><WaitingForOutput /></div>}
    </div>
  );
}
