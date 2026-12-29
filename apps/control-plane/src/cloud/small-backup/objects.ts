import { isUtf8 } from "node:buffer";
import { FILE_LIMIT, drive, type Omission, type Payload } from "./format.js";
import { check, escapeBytes, type Git } from "./git.js";

export class Contents {
  readonly data = new Map<string, Payload>();
  constructor(private remaining: number) {}

  fork() {
    const staged = new Contents(this.remaining);
    for (const [hash, value] of this.data) staged.data.set(hash, value);
    return staged;
  }

  add(id: string, value: Payload) {
    const prior = this.data.get(id);
    if (prior) {
      check(prior.type === value.type && prior.bytes.equals(value.bytes));
      return true;
    }
    if (value.bytes.length > this.remaining) return false;
    this.remaining -= value.bytes.length;
    this.data.set(id, value);
    return true;
  }

  async history(run: Git, tip: string, bases: string[], refuse: (path: string, reason: Omission["reason"]) => void) {
    if (bases.includes(tip)) return [];
    const objects = (await run(["rev-list", "--reverse", "--topo-order", "--objects", "--no-object-names", tip, "--not", ...bases])).toString().trim().split("\n").filter(Boolean);
    if (!objects.length) return [];
    return this.importObjects(run, objects, refuse);
  }

  async importObjects(run: Git, ids: string[], refuse: (path: string, reason: Omission["reason"]) => void) {
    if (!ids.length) return [];
    const details = (await run(["cat-file", "--batch-check"], ids.join("\n") + "\n")).toString().trim().split("\n").map(line => {
      const [id, type, size] = line.split(" ");
      check(id && type && size && ["commit", "tree", "blob"].includes(type));
      return { id, type, size: Number(size) };
    });
    const sizes = new Map(details.map(entry => [entry.id, entry.size]));
    const needed = details.filter(entry => !this.data.has(entry.id));
    const fits = needed.reduce((sum, entry) => sum + entry.size, 0) <= this.remaining;
    let allowed = true;
    const inspect = (raw: Buffer, hash: string) => {
      if (!isUtf8(raw)) { refuse(escapeBytes(raw), "encoding"); allowed = false; return; }
      const path = raw.toString();
      const size = sizes.get(hash);
      if (drive(path)) { refuse(path, "drive"); allowed = false; }
      else if (size !== undefined && size > FILE_LIMIT) { refuse(path, "file_limit"); allowed = false; }
      else if (!fits && size !== undefined && !this.data.has(hash)) refuse(path, "workspace_limit");
    };
    const commits = details.filter(entry => entry.type === "commit").map(entry => entry.id);
    if (commits.length) await inspectPaths(run, commits, inspect);
    if (details.some(entry => entry.type === "blob" && entry.size > FILE_LIMIT)) {
      if (allowed) refuse("", "file_limit");
      return null;
    }
    if (!allowed || !fits) {
      if (!fits) refuse("", "workspace_limit");
      return null;
    }
    if (needed.length) {
      const bytes = await run(["cat-file", "--batch"], needed.map(o => o.id + "\n").join(""));
      let offset = 0;
      for (const { id, type, size } of needed) {
        const end = bytes.indexOf(10, offset);
        check(end >= offset && bytes.toString("ascii", offset, end) === [id, type, size].join(" "));
        offset = end + 1;
        check(bytes[offset + size] === 10 && this.add(id, { type, bytes: bytes.subarray(offset, offset + size) }));
        offset += size + 1;
      }
      check(offset === bytes.length);
    }
    return ids;
  }
}

// rev-list gives one path hint per object, but the same blob may also have
// appeared under Drive. Walk one complete tree and every subsequent change,
// including merge resolutions and additional roots, in parent-first order.
async function inspectPaths(run: Git, commits: string[], inspect: (path: Buffer, hash: string) => void) {
  const first = await run(["ls-tree", "-rz", commits[0]!]);
  for (let start = 0; start < first.length;) {
    const tab = first.indexOf(9, start), end = first.indexOf(0, start);
    check(tab > start && end > tab);
    inspect(first.subarray(tab + 1, end), first.toString("ascii", start, tab).split(" ")[2]!);
    start = end + 1;
  }
  if (commits.length < 2) return;
  const delta = await run(["diff-tree", "--stdin", "--no-commit-id", "-r", "-m", "--root", "--raw", "-z",
    "--no-abbrev", "--no-renames"], commits.slice(1).join("\n") + "\n");
  for (const { path, oid, mode } of changesIn(delta)) if (mode !== "000000") inspect(path, oid);
}

export function* changesIn(delta: Buffer) {
  for (let start = 0; start < delta.length;) {
    const separator = delta.indexOf(0, start), end = delta.indexOf(0, separator + 1);
    check(separator > start && end > separator && delta[start] === 58);
    const fields = delta.toString("ascii", start, separator).split(" ");
    check(fields.length === 5);
    yield { path: delta.subarray(separator + 1, end), oid: fields[3]!, mode: fields[1]! };
    start = end + 1;
  }
}
