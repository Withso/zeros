// A GitHub release body may hold 125,000 characters, and one argument over 128 KiB
// never reaches `gh` at all. A release that carries a thousand changes exceeds both,
// so release-promote.yml fits its notes here and hands `gh` a file.

/** Bytes, which never undercount characters, with room left under GitHub's limit. */
export const RELEASE_NOTES_LIMIT = 120_000;

const size = (text: string) => Buffer.byteLength(text, "utf8");
const CHANGELOG = "**Full Changelog**";

/** Keeps whole lines from the top, then says how many changes were left out. The
 *  changelog link and whatever follows it (the footer) always stay. */
export function fitReleaseNotes(body: string, limit = RELEASE_NOTES_LIMIT): string {
  if (size(body) <= limit) return body;
  const lines = body.split("\n");
  const link = lines.findLastIndex(line => line.startsWith(CHANGELOG));
  const head = link < 0 ? lines : lines.slice(0, link), tail = link < 0 ? [] : lines.slice(link);
  const changes = (from: number) => head.slice(from).filter(line => line.startsWith("* ")).length;
  const note = (from: number) => `* …and ${changes(from)} more changes${tail.length ? ", listed in the full changelog below." : "."}`;
  const join = (kept: number) => [...head.slice(0, kept), note(kept), ...(tail.length ? ["", ...tail] : [])].join("\n");
  let kept = 0, used = size(join(0));
  // The note only shrinks as lines are kept, so the first measurement bounds every later one.
  while (kept < head.length && used + size(head[kept]!) + 1 <= limit) used += size(head[kept++]!) + 1;
  while (kept > 0 && !head[kept - 1]!.trim()) kept--;
  return join(kept);
}
