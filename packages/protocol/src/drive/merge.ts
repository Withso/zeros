import { diffArrays } from "diff";

export const maxTextBytes = 1_000_000;

interface Edit {
  start: number;
  end: number;
  lines: string[];
}

export function lineEdits(base: string[], next: string[]): Edit[] | null {
  let start = 0;
  while (start < base.length && base[start] === next[start]) start++;
  let end = base.length,
    other = next.length;
  while (end > start && other > start && base[end - 1] === next[other - 1]) {
    end--;
    other--;
  }
  if (end === start && other === start) return [];
  // Bound the two quadratic comparisons by edit distance, never wall time.
  const changes = diffArrays(base.slice(start, end), next.slice(start, other), { maxEditLength: 256 });
  if (!changes) return null;
  const result: Edit[] = [];
  let at = start;
  for (const change of changes) {
    if (change.added) {
      const previous = result.at(-1);
      if (previous && previous.end === at) previous.lines = change.value;
      else result.push({ start: at, end: at, lines: change.value });
    } else {
      if (change.removed) result.push({ start: at, end: at + change.count, lines: [] });
      at += change.count;
    }
  }
  return result;
}

export function mergeLines(start: Uint8Array, current: Uint8Array, incoming: Uint8Array): Uint8Array | null {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const encoder = new TextEncoder();
  if ([start, current, incoming].some((bytes) => bytes.length > maxTextBytes || bytes.includes(0))) return null;
  let original, saved, next;
  try {
    original = decoder.decode(start);
    saved = decoder.decode(current);
    next = decoder.decode(incoming);
  } catch {
    return null;
  }
  if (saved === next || original === next) return current;
  if (original === saved) return incoming;
  if (!original) return encoder.encode(saved + (saved.endsWith("\n") ? "" : "\n") + next);
  // Keep pathological line counts out of the diff. Both originals survive as files.
  const limit = 25_000;
  const [base, first, second] = [original, saved, next].map((text) => text.split("\n", limit));
  if ([base, first, second].some((lines) => lines.length === limit)) return null;
  const left = lineEdits(base, first);
  if (!left) return null;
  const right = lineEdits(base, second);
  if (!right) return null;
  const ordered = [...left, ...right].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: string[] = [];
  let cursor = 0;
  let previous: Edit | undefined;
  for (const edit of ordered) {
    if (
      previous &&
      previous.start === edit.start &&
      previous.end === edit.end &&
      previous.lines.length === edit.lines.length &&
      previous.lines.every((line, i) => line === edit.lines[i])
    )
      continue;
    if (edit.start < cursor) return null;
    for (; cursor < edit.start; cursor++) out.push(base[cursor]);
    for (const line of edit.lines) out.push(line);
    cursor = edit.end;
    previous = edit;
  }
  for (; cursor < base.length; cursor++) out.push(base[cursor]);
  return encoder.encode(out.join("\n"));
}
