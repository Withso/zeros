import { DesignFrameDraft, type DesignFrameEdit } from "@zeros/design-runtime/agent-change";
import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { DesignFrameVersion, designStylesOverlap, type DesignConflict } from "@zeros/design-runtime/agent-seen";
import { healDesignHtmlIdentities } from "@zeros/design-web/html";
import { diffArrays } from "diff";

/** What a layer is: its values, its `tag`, and in `place` what it stands in. */
type Facts = Map<string, string>;
/** Absent for the frame's own page. */
type Layer = string | undefined;
interface Versions { was: DesignFrameVersion; made: DesignFrameVersion; now: DesignFrameVersion }
interface Hunk { start: number; end: number; pieces: string[] }

/** Two texts that differ in more places than this are taken as different in one. */
const MAX_DIFFERENCES = 1_000;
const FILE = "frame.html";

/** The frame `now` without the change that made `after` out of `before`, but
 * with all that others did to it since. If they changed one of the same things,
 * it names those, or none when it is only the text that no longer fits. */
export function takeBackDesignFrameChange(before: string, after: string, now: string): { source: string } | { conflicts: DesignConflict[] } {
  if (now === after || now === before) return { source: before };
  // With every id written, a layer that shifts keeps its own.
  const [was, made, current] = [before, after, now].map(source => new DesignFrameVersion(healDesignHtmlIdentities(source, { native: true }).source));
  const versions = { was: was!, made: made!, now: current! };
  const { layers, conflicts } = wanted(versions);
  if (conflicts.length) return { conflicts };
  for (const source of merged(versions))
    if (fits(new DesignFrameVersion(source), layers, versions)) return { source: withoutIds(source, new Set([before, now].flatMap(savedIds))) };
  return { conflicts: [] };
}

/** Takes the ids that are not `saved` out again, but for the layers that would
 * get another one now. */
function withoutIds(source: string, saved: ReadonlySet<string>): string {
  const layers = designFrameLayers(source);
  const extra = new Set(layers.filter(({ key }) => !saved.has(key)));
  for (;;) {
    const less = replaced(source, [...extra].map(({ element }) => {
      const { startOffset, endOffset } = element.sourceCodeLocation!.attrs!["data-oid"]!;
      return { start: startOffset - 1, end: endOffset, text: "" };
    }));
    const others = designFrameLayers(less);
    const lost = layers.filter((layer, index) => extra.has(layer) && others[index]!.key !== layer.key);
    if (!lost.length) return less;
    for (const layer of lost) extra.delete(layer);
  }
}

const savedIds = (source: string) => designFrameLayers(source).flatMap(({ element, key }) => (element.sourceCodeLocation!.attrs?.["data-oid"] ? [key] : []));

/** What each layer is to be afterwards. */
function wanted({ was, made, now }: Versions): { layers: ReadonlyMap<Layer, Facts>; conflicts: DesignConflict[] } {
  const layers = new Map<Layer, Facts>(), conflicts: DesignConflict[] = [];
  for (const layer of new Set([undefined, ...was.keys, ...made.keys, ...now.keys])) {
    const old = factsOf(was, layer), own = factsOf(made, layer), current = factsOf(now, layer);
    const told = new Set<string>();
    const conflict = (property: string) => {
      if (!told.has(property)) conflicts.push({ layer, property, current: (property === "place" ? now.parentOf(layer!) : current!.get(property)) ?? null });
      told.add(property);
    };
    if (!own) {
      layers.set(layer, current ?? old!);
      continue;
    }
    const changes = differences(own, old);
    if (!old) {
      // It goes, unless someone made it more than this change did.
      if (current) differences(own, current).forEach(conflict);
      continue;
    }
    if (!current) {
      if (changes.length) conflicts.push({ layer, property: "layer", current: null });
      continue;
    }
    const facts = new Map(current);
    for (const property of changes) {
      const since = differences(own, current).filter(other => current.get(other) !== old.get(other) && meet(property, other));
      since.forEach(conflict);
      if (!since.includes(property)) set(facts, property, old.get(property));
    }
    layers.set(layer, facts);
  }
  for (const [layer, facts] of layers) {
    const place = facts.get("place");
    if (!place || layers.has(place)) continue;
    // Someone put it into what goes, or took away what it goes back into.
    conflicts.push(now.has(layer!) ? { layer, property: "layer", current: now.markupOf(layer!) } : { layer: place, property: "layer", current: null });
  }
  for (const layer of layers.keys())
    if (reordered(was, made, layer) && reordered(made, now, layer) && reordered(was, now, layer))
      conflicts.push({ layer, property: "layers", current: now.childrenOf(layer).join(" ") });
  return { layers, conflicts };
}

/** Whether `source` came out as wanted. Text that is put together again says
 * nothing about that by itself. */
function fits(source: DesignFrameVersion, layers: ReadonlyMap<Layer, Facts>, { was, made, now }: Versions): boolean {
  return source.keys.length === layers.size - 1 && [...layers].every(([layer, facts]) => {
    const own = factsOf(source, layer);
    if (!own || differences(own, facts).length) return false;
    const byThis = reordered(was, made, layer) && reordered(was, now, layer), byOthers = reordered(made, now, layer);
    return (byThis || !reordered(source, now, layer)) && (byOthers || !reordered(source, was, layer));
  });
}

/** Values and places go back as edits, because a tag holds many of them. What
 * then still differs are whole tags, words and rules, and those are text. */
function merged(versions: Versions): Iterable<string> {
  const { was, made, now } = versions;
  const drafts = { was: draftOf(was), made: draftOf(made), now: draftOf(now) };
  const edit = (version: keyof Versions, layer: Layer, edit: DesignFrameEdit) => {
    try {
      drafts[version].edit({ file: FILE, layer }, edit);
      return true;
    } catch {
      // An edit cannot say everything that a file can.
      return false;
    }
  };
  for (const { layer, edits: [own, current] } of [...valuesBack(versions), ...placesBack(versions)])
    if (edit("made", layer, own) && current && !edit("now", layer, current)) return [];
  // What others moved is there already, for this change to go back in it.
  for (const { layer, edits: [own, old] } of placesBack({ was: now, made, now: was }))
    if (edit("made", layer, own) && old && !edit("was", layer, old)) return [];
  const theirs = drafts.now.source(FILE), base = dressed(drafts.made.source(FILE), theirs);
  return woven(base, dressed(drafts.was.source(FILE), base), theirs);
}

const draftOf = ({ source }: DesignFrameVersion) => new DesignFrameDraft(new Map([[FILE, source]]));

interface Back { layer: Layer; edits: [made: DesignFrameEdit, now?: DesignFrameEdit] }

function valuesBack({ was, made, now }: Versions): Back[] {
  const [head, headNow] = [made, now].map(version => version.valuesOf(undefined)!.get("head"));
  return [undefined, ...was.keys].flatMap((layer): Back[] => {
    const old = was.valuesOf(layer)!, own = made.valuesOf(layer), current = now.valuesOf(layer);
    // Where nobody else wrote, the text itself goes back, as it was written.
    if (!own || !current || (head === headNow && tagOf(made, layer)?.text === tagOf(now, layer)?.text)) return [];
    const edit = (properties: string[]): DesignFrameEdit | undefined => {
      const back = (some: string[]) => (some.length ? Object.fromEntries(some.map(property => [property === "name" ? "data-name" : property.replace(/^@/, ""), old.get(property) ?? null])) : undefined);
      const styles = back(properties.filter(isStyle)), attributes = back(properties.filter(property => !isStyle(property)));
      return styles || attributes ? { ...(styles && { styles }), ...(attributes && { attributes }) } : undefined;
    };
    const changes = differences(own, old).filter(property => property !== "text" && property !== "head");
    const all = edit(changes);
    return all ? [{ layer, edits: [all, edit(changes.filter(property => current.get(property) === own.get(property)))] }] : [];
  });
}

function placesBack({ was, made, now }: Versions): Back[] {
  const moved = new Set([undefined, ...was.keys].flatMap(holder => movedIn(was, made, holder)));
  const back = new Set<string>();
  return was.keys.flatMap((layer): Back[] => {
    const holder = was.parentOf(layer);
    const stands = (version: DesignFrameVersion, key = layer) => version.has(key) && version.parentOf(key) === holder;
    if (!moved.has(layer) || !now.has(layer) || (holder !== undefined && !(made.has(holder) && now.has(holder)))) return [];
    const siblings = was.childrenOf(holder);
    const beside = siblings.slice(0, siblings.indexOf(layer)).reverse().find(key => back.has(key) || (!moved.has(key) && stands(made, key) && stands(now, key)));
    const isBack = stands(now) && !(stands(made) && reordered(was, now, holder));
    back.add(layer);
    const edit: DesignFrameEdit = { move: { to: { file: FILE, layer: beside ?? holder }, at: beside === undefined ? "start" : "after" } };
    return [{ layer, edits: [edit, isBack ? undefined : edit] }];
  });
}

/** The layers in `holder` that `other` has somewhere else, or in another order. */
function movedIn(one: DesignFrameVersion, other: DesignFrameVersion, holder: Layer): string[] {
  const children = one.childrenOf(holder), there = other.childrenOf(holder);
  return diffArrays(children, there).flatMap(({ removed, value }) => (removed ? value.filter(key => other.has(key)) : []));
}

/** `source` with the tags of `like` where both say the same. Then an id that
 * was saved or another spacing is no difference. */
function dressed(source: string, like: string): string {
  const own = new DesignFrameVersion(source), other = new DesignFrameVersion(like);
  const tags = [undefined, ...own.keys].flatMap(layer => {
    const tag = tagOf(own, layer), better = tagOf(other, layer);
    if (!tag || !better || differences(factsOf(own, layer)!, factsOf(other, layer)).some(property => property !== "text" && property !== "place")) return [];
    return [{ ...tag, text: better.text }];
  });
  return replaced(source, tags);
}

function replaced(source: string, spans: { start: number; end: number; text: string }[]): string {
  let at = 0;
  const parts = spans.sort((a, b) => a.start - b.start).flatMap(({ start, end, text }) => { const kept = source.slice(at, start); at = end; return [kept, text]; });
  return parts.join("") + source.slice(at);
}

/** Both changes of `base` in one text, in each way that they do not meet. */
function* woven(base: string, back: string, theirs: string): Generator<string> {
  const pieces = piecesOf(base), ours = hunksOf(pieces, piecesOf(back)), others = hunksOf(pieces, piecesOf(theirs));
  for (const [down, theirsDown] of [[true, true], [true, false], [false, true], [false, false]] as const) {
    const text = together(pieces, [...slid(ours, pieces, down), ...slid(others, pieces, theirsDown)]);
    if (text !== undefined) yield text;
  }
}

function together(pieces: readonly string[], hunks: Hunk[]): string | undefined {
  const size = ({ start, end }: Hunk) => end - start;
  const text: string[] = [];
  let at = 0, last: Hunk = { start: 0, end: 0, pieces: [] };
  for (const hunk of hunks.sort((a, b) => a.start - b.start || Number(size(a) > 0) - Number(size(b) > 0) || size(b) - size(a))) {
    const meets = hunk.start < at, inside = meets && hunk.end <= at;
    if (last.start === hunk.start && last.end === hunk.end && last.pieces.join("") === hunk.pieces.join("")) continue;
    // What one of them takes away is gone, whatever the other does in it.
    if (inside && !(last.pieces.length && hunk.pieces.length)) continue;
    if (meets && last.pieces.length && hunk.pieces.length) return undefined;
    text.push(pieces.slice(at, hunk.start).join(""), hunk.pieces.join(""));
    at = Math.max(at, hunk.end);
    last = meets ? { ...hunk, start: last.start, pieces: [...last.pieces, ...hunk.pieces] } : hunk;
  }
  return text.join("") + pieces.slice(at).join("");
}

/** Tags, the starts of lines, and words. A quoted value may hold ">". Every
 * part ends at the next "<", so an unclosed one is not read again and again. */
const piecesOf = (source: string): string[] =>
  source.match(/<!--[^<]*?-->|<(?:"[^"<]*"|'[^'<]*'|[^<>"'])*>|\n[ \t]*|[^<\n]+|</g) ?? [];

function hunksOf(base: readonly string[], next: readonly string[]): Hunk[] {
  let start = 0, end = 0;
  while (start < base.length && start < next.length && base[start] === next[start]) start++;
  while (end < base.length - start && end < next.length - start && base[base.length - 1 - end] === next[next.length - 1 - end]) end++;
  const [removed, added] = [base, next].map(pieces => pieces.slice(start, pieces.length - end)) as [string[], string[]];
  const parts = diffArrays(removed, added, { maxEditLength: MAX_DIFFERENCES }) ??
    [{ removed: true, added: false, value: removed }, { removed: false, added: true, value: added }];
  const hunks: Hunk[] = [];
  let at = start;
  for (const { removed, added, value } of parts) {
    if (!removed && !added) {
      at += value.length;
      continue;
    }
    if (hunks.at(-1)?.end !== at) hunks.push({ start: at, end: at, pieces: [] });
    const hunk = hunks.at(-1)!;
    if (added) hunk.pieces = [...hunk.pieces, ...value]; else hunk.end = at += value.length;
  }
  return hunks;
}

/** One of several equal pieces can stand for the one that is new or gone: the
 * last, or the first. A change beside it may leave room for only one of them. */
function slid(hunks: readonly Hunk[], base: readonly string[], down: boolean): Hunk[] {
  return hunks.map((hunk, index) => {
    const { start, end, pieces } = hunk;
    if (start !== end && pieces.length) return hunk;
    const moving = start === end ? pieces : base.slice(start, end), size = moving.length;
    const from = hunks[index - 1]?.end ?? 0, to = hunks[index + 1]?.start ?? base.length;
    let by = 0;
    if (down) while (end + by < to && base[end + by] === (by < size ? moving[by] : base[end + by - size])) by++;
    else while (start - by > from && base[start - by - 1] === (by < size ? moving[size - 1 - by] : base[start - by - 1 + size])) by++;
    const row = down ? [...moving, ...base.slice(end, end + by)].slice(by) : [...base.slice(start - by, start), ...moving].slice(0, size);
    const step = down ? by : -by;
    return { start: start + step, end: end + step, pieces: start === end ? row : [] };
  });
}

function factsOf(version: DesignFrameVersion, layer: Layer): Facts | undefined {
  const values = version.valuesOf(layer);
  if (!values) return undefined;
  const facts = new Map(values);
  // Rules and links have no layer. They are text to put together again.
  facts.delete("head");
  if (layer !== undefined) facts.set("place", version.parentOf(layer) ?? "").set("tag", version.elementOf(layer)!.tagName);
  return facts;
}

function tagOf(version: DesignFrameVersion, layer: Layer) {
  const tag = version.elementOf(layer)?.sourceCodeLocation?.startTag;
  return tag && { start: tag.startOffset, end: tag.endOffset, text: version.source.slice(tag.startOffset, tag.endOffset) };
}

function set(facts: Facts, property: string, value: string | undefined): void {
  if (value === undefined) facts.delete(property); else facts.set(property, value);
}

const differences = (one: ReadonlyMap<string, string>, other: ReadonlyMap<string, string> = new Map()) =>
  [...new Set([...one.keys(), ...other.keys()])].filter(property => one.get(property) !== other.get(property));

const isStyle = (property: string) => !/^(?:@.*|name|text|place|tag)$/.test(property);
const meet = (one: string, other: string) => one === other || (isStyle(one) && isStyle(other) && designStylesOverlap(one, other));

/** Whether the layers in `layer` that both have stand in another order. */
function reordered(one: DesignFrameVersion, other: DesignFrameVersion, layer: Layer): boolean {
  const [first, second] = [one.childrenOf(layer), other.childrenOf(layer)];
  const inBoth = (keys: string[], others: string[]) => { const there = new Set(others); return keys.filter(key => there.has(key)); };
  return inBoth(first, second).join("\0") !== inBoth(second, first).join("\0");
}
