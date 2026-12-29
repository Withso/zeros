import { FILE_LIMIT, drive, type Omission, type Payload } from "./format.js";
import { check, paths, type Git } from "./git.js";

export class Contents {
  readonly data = new Map<string, Payload>();
  constructor(private remaining: number) {}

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
    const objects = (await run(["rev-list", "--objects", "--no-object-names", tip, "--not", ...bases])).toString().trim().split("\n").filter(Boolean);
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
    // A blob may occur under more than one name. rev-list's single path hint
    // cannot establish that no commit or stash contains a Drive entry.
    for (const entry of details) {
      if (entry.type !== "commit") continue;
      for (const item of paths(await run(["ls-tree", "-rz", entry.id]))) {
        const split = item.indexOf("\t"), path = item.slice(split + 1);
        const hash = item.slice(0, split).split(" ")[2]!;
        const size = sizes.get(hash);
        if (drive(path)) { refuse(path, "drive"); allowed = false; }
        else if (size !== undefined && size > FILE_LIMIT) { refuse(path, "file_limit"); allowed = false; }
        else if (!fits && size !== undefined && !this.data.has(hash)) refuse(path, "workspace_limit");
      }
    }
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
