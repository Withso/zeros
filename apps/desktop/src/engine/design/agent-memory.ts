import { DesignFrameSight } from "@zeros/design-runtime/agent-seen";
import { DESIGN_TOOL_LIMITS } from "@zeros/design-runtime/agent-tools";
import path from "node:path";
import type { DesignAgentAnswer, DesignAgentChange } from "./agent-save";
import type { DesignAgentFolder } from "./agent-target";

/** Text one conversation holds on to. A frame that has to go is looked at again. */
const KEPT_CHARS = 16 * 1024 * 1024;
/** Frames and notes on the canvas whose lines one conversation remembers. */
const KEPT_LINES = 10_000;
/** Changes one conversation can take back. */
const KEPT_CHANGES = 100;

/** What a line says of a frame or a note: `name`, `text`, `x`, `y`, `width`
 * and `height`. Null for words that it cut. */
type Values = ReadonlyMap<string, string | null>;
interface Line { box?: Partial<Record<"x" | "y" | "width" | "height", number>>; name?: string; text?: string }

/** A change that landed, with what the agent sent for it and got. */
export interface DesignAgentDone { change: DesignAgentChange; input: string; answer: DesignAgentAnswer }

/** What one conversation saw of the designs it works on, for as long as it lasts. */
export class DesignAgentMemory {
  private frames = new Map<string, DesignFrameSight>();
  private lines = new Map<string, Values>();
  private readonly changes = new Map<string, DesignAgentDone>();
  /** Text it held on to when it was last trimmed. */
  size = 0;

  frame(folder: DesignAgentFolder, file: string): DesignFrameSight | undefined {
    const key = keyOf(folder, file);
    const sight = this.frames.get(key);
    if (sight) keepLast(this.frames, key, sight);
    return sight;
  }

  /** The conversation saw this frame. What it knew of it before stays: a picture or
   * a finding does not show what else is new. */
  saw(folder: DesignAgentFolder, file: string, source: string): DesignFrameSight {
    const known = this.frame(folder, file);
    if (known) return known;
    const sight = new DesignFrameSight(source);
    this.frames.set(keyOf(folder, file), sight);
    this.trim();
    return sight;
  }

  /** The conversation read a line about a frame, or about a note by its page
   * folder and id. Long words are cut in it unless it had them in `full`. */
  listed(folder: DesignAgentFolder, address: string, line: Line, full = false): void {
    const key = keyOf(folder, address), known = this.lines.get(key);
    const cut = (property: string, value: string) => !full && (property === "name" || property === "text") && value.length > DESIGN_TOOL_LIMITS.textChars;
    keepLast(this.lines, key, new Map([...designLineValues(line)].map(([property, value]) =>
      [property, cut(property, value) ? known?.get(property) ?? null : value] as const)));
    if (this.lines.size > KEPT_LINES) this.lines.delete(this.lines.keys().next().value!);
  }

  /** Whether the conversation read all of these about it. */
  knows(folder: DesignAgentFolder, address: string, properties: Iterable<string>): boolean {
    const known = this.lines.get(keyOf(folder, address));
    return known !== undefined && [...properties].every(property => known.get(property) !== null);
  }

  /** Which of the values that an edit sets are `now` not what the conversation
   * read, and not what it wants either. `wanted` has undefined for one that goes. */
  changed(folder: DesignAgentFolder, address: string, now: Line, wanted: ReadonlyMap<string, string | undefined>): { property: string; current: string | null }[] {
    const known = this.lines.get(keyOf(folder, address)), current = designLineValues(now);
    return [...wanted].flatMap(([property, value]) => {
      const there = current.get(property), read = known?.get(property);
      return !known || read === null || there === read || there === value ? [] : [{ property, current: there ?? null }];
    });
  }

  /** The conversation wrote these values, or was told of them. */
  wrote(folder: DesignAgentFolder, address: string, now: Line, properties: Iterable<string>): void {
    const key = keyOf(folder, address), values = designLineValues(now);
    const next = new Map(this.lines.get(key) ?? [...values.keys()].map(property => [property, null] as const));
    for (const property of properties) {
      const value = values.get(property);
      if (value === undefined) next.delete(property); else next.set(property, value);
    }
    keepLast(this.lines, key, next);
  }

  /** These frames have other files now. Two can have changed places. */
  moved(folder: DesignAgentFolder, files: readonly { file: string; to: string }[]): void {
    for (const map of [this.frames, this.lines] as Map<string, unknown>[]) {
      const known = files.map(({ file, to }) => [keyOf(folder, to), map.get(keyOf(folder, file))] as const);
      for (const { file } of files) map.delete(keyOf(folder, file));
      for (const [key, value] of known) if (value) map.set(key, value); else map.delete(key);
    }
  }

  /** A Design folder has another name now. What the conversation saw and did in it stays. */
  renamed(root: string, from: string, to: string): void {
    const before = path.join(root, from, path.sep), after = path.join(root, to, path.sep);
    const known = (key: string) => key.startsWith(before) ? after + key.slice(before.length) : key;
    this.frames = new Map([...this.frames].map(([key, sight]) => [known(key), sight]));
    this.lines = new Map([...this.lines].map(([key, values]) => [known(key), values]));
    for (const done of this.changes.values()) {
      const { folder } = done.change;
      if (folder.checkout.root === root && folder.directory === from)
        done.change = { ...done.change, folder: { ...folder, directory: to, address: `${folder.checkout.prefix}${to}/` } };
    }
  }

  /** What is at this address is new, or gone. */
  forget(folder: DesignAgentFolder, address: string): void {
    this.frames.delete(keyOf(folder, address));
    this.lines.delete(keyOf(folder, address));
  }

  did(done: DesignAgentDone): void {
    this.changes.set(done.change.id, done);
  }

  change(id: string): DesignAgentChange | undefined {
    return this.changes.get(id)?.change;
  }

  get last(): DesignAgentDone | undefined {
    return [...this.changes.values()].at(-1);
  }

  /** The latest frames and changes that fit, and always the last one. */
  trim(): void {
    let size = 0;
    for (const [key, sight] of [...this.frames].reverse()) {
      sight.rest();
      size += sight.size;
      if (size > KEPT_CHARS && size > sight.size) this.frames.delete(key);
    }
    let chars = 0;
    for (const [index, [id, { change: { frames } }]] of [...this.changes].reverse().entries()) {
      for (const { before, after } of frames) chars += (before?.source.length ?? 0) + (after?.source.length ?? 0);
      if (index && (index >= KEPT_CHANGES || chars > KEPT_CHARS)) this.changes.delete(id);
    }
    this.size = size + chars;
  }
}

/** As a line shows them: whole pixels, and words on one line. */
export function designLineValues({ box, name, text }: Line): Map<string, string> {
  return new Map([
    ...Object.entries(box ?? {}).map(([side, value]) => [side, String(Math.round(value))] as const),
    ...Object.entries({ name, text }).flatMap(([property, words]) => (words === undefined ? [] : [[property, words.replace(/\s+/g, " ").trim()] as const])),
  ]);
}

const keyOf = ({ checkout: { root }, directory }: DesignAgentFolder, address: string) => path.join(root, directory, address);

function keepLast<Value>(map: Map<string, Value>, key: string, value: Value): void {
  map.delete(key);
  map.set(key, value);
}
