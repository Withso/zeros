import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { readWorkspaceFile } from "../../platform/files";
import { splitFrontMatter } from "../../shell/workbench/tabs/markdown-front-matter";
import { renderMarkdownSegments, type MarkdownSegment } from "../agent/markdown";
import type { RunnableText } from "./block-run";
import { commandOf } from "./command-block";
import { commandBlockKey, commandWords, isActiveRun } from "./command-runs";
import { placeOnline } from "./place";
import { commandRuns } from "./runs";

const FILE = "file:";
/** A command that is gone from its file at one look and at the next one ends. A file that is being written can miss it for a moment. */
const LOOK_MS = 10_000;

/** A file's preview, whose commands run in its workspace's folder. */
export const fileText = (folder: string, path: string, active: boolean): RunnableText => ({ source: FILE + folder, part: path, folder, active });

const commandsIn = (segments: readonly MarkdownSegment[]) => segments.map(segment => segment.type === "code" ? commandOf(segment) : null);

/** Each command's number among the same commands of its file. One that has a run keeps its number when another one goes, so that a run
 * stays with its command while the file changes around it. */
function numbered(source: string, part: string, commands: readonly (string | null)[]): number[] {
  const words = commands.map(command => command === null ? null : commandWords(command)), numbers = new Map<string, number[]>();
  const runs = commandRuns.of(source, part).sort((a, b) => Number(isActiveRun(b)) - Number(isActiveRun(a)) || a.block.index - b.block.index);
  for (const text of new Set(words)) if (text !== null) {
    const count = words.filter(other => other === text).length;
    const used = new Set(runs.filter(({ block }) => commandWords(block.text) === text).slice(0, count).map(({ block }) => block.index));
    for (let next = 0; used.size < count; next++) used.add(next);
    numbers.set(text, [...used].sort((a, b) => a - b));
  }
  return words.map(text => text === null ? 0 : numbers.get(text)!.shift()!);
}

/** What a file's commands need to run where they stand. */
export function useFileRuns(text: RunnableText | undefined, segments: readonly MarkdownSegment[]): { places: readonly number[]; runs: RunnableText | undefined } {
  // A file that was gone for a moment comes back in a new preview, maybe changed: that counts as a change too.
  const { source, part = "" } = text ?? {}, changed = useRef(performance.now());
  useLayoutEffect(() => () => { changed.current = performance.now(); }, [segments]);
  const commands = useMemo(() => source === undefined ? [] : commandsIn(segments), [source, segments]);
  const now = () => source === undefined ? "" : numbered(source, part, commands).join();
  const numbers = useSyncExternalStore(
    useCallback((listener: () => void) => source === undefined ? () => {} : commandRuns.subscribe(null, listener), [source]), now, now);
  return { places: useMemo(() => numbers.split(",").map(Number), [numbers]), runs: useMemo(() => text && { ...text, changedAt: () => changed.current }, [text]) };
}

/** Runs whose command didn't stand in their file at the last look. */
const missed = new Set<string>(), looking = new Set<string>();

/** Reads the file itself, which no tab may show any more. */
async function look(name: string, source: string, part: string): Promise<void> {
  const cwd = source.slice(FILE.length);
  if (looking.has(name) || !placeOnline(cwd)) return;
  looking.add(name);
  const file = await readWorkspaceFile(cwd, part).catch(() => null);
  looking.delete(name);
  const text = file?.kind === "text" ? file.content : file?.error === "file no longer exists on disk" ? "" : undefined;
  // One that can't be read now says nothing.
  if (text === undefined) return;
  const commands = commandsIn(renderMarkdownSegments(splitFrontMatter(text)?.body ?? text)), places = numbered(source, part, commands);
  const there = new Set(commands.flatMap((command, at) => command === null ? [] : commandBlockKey({ source, part, index: places[at]!, text: command })));
  for (const run of commandRuns.of(source, part).filter(isActiveRun)) {
    if (there.has(run.key)) missed.delete(run.id);
    else if (missed.delete(run.id)) commandRuns.forget(({ id }) => id === run.id);
    else missed.add(run.id);
  }
}

/** Ends the commands of files that don't stand in them any more: nobody could see or stop them. */
export function startFileRuns(): () => void {
  const timer = setInterval(() => {
    const files = new Map(commandRuns.of(FILE).filter(isActiveRun).map(({ block: { source, part } }) => [JSON.stringify([source, part]), { source, part }]));
    if (!files.size) missed.clear();
    for (const [name, { source, part }] of files) void look(name, source, part);
  }, LOOK_MS);
  return () => clearInterval(timer);
}
