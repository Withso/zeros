import { useEffect, useMemo } from "react";
import type { MarkdownSegment } from "../agent/markdown";
import type { RunnableText } from "./block-run";
import { commandOf } from "./command-block";
import { commandBlockKey } from "./command-runs";
import { commandRuns } from "./runs";

/** A file that is being written can be empty or gone for a moment. */
const GONE_MS = 2_000;
const NOTHING: ReadonlySet<string> = new Set();

/** A file's preview, whose commands run in its workspace's folder. */
export const fileText = (folder: string, path: string, active: boolean): RunnableText => ({ source: `file:${folder}`, part: path, folder, active });

/** Ends the commands of a file that don't stand in it any more, as nobody could see or stop them. `keys`: those that do, or null
 * for a file that isn't read. */
function useKept(text: RunnableText | undefined, keys: ReadonlySet<string> | null): void {
  const { source, part } = text ?? {};
  useEffect(() => {
    if (!source || !keys) return;
    const timer = setTimeout(() => commandRuns.forget(({ key, block }) => block.source === source && block.part === part && !keys.has(key)), GONE_MS);
    return () => clearTimeout(timer);
  }, [source, part, keys]);
}

export const useGoneFile = (text: RunnableText | undefined, gone: boolean): void => useKept(text, gone ? NOTHING : null);

/** The place of each segment's command among the same commands of the file, so that a run stays with it when the file changes around it. */
export function useFileRuns(text: RunnableText | undefined, segments: readonly MarkdownSegment[]): readonly number[] {
  const { source, part = "" } = text ?? {};
  const { places, keys } = useMemo(() => {
    const seen = new Map<string, number>(), keys = new Set<string>();
    const places = source === undefined ? [] : segments.map(segment => {
      const command = segment.type === "code" ? commandOf(segment) : null;
      if (command === null) return 0;
      const index = seen.get(command) ?? 0;
      seen.set(command, index + 1);
      keys.add(commandBlockKey({ source, part, index, text: command }));
      return index;
    });
    return { places, keys };
  }, [source, part, segments]);
  useKept(text, keys);
  return places;
}
