import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual, promisify } from "node:util";
import { createGzip, gzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { withinBudget, type Budget } from "./deadline.js";
import { projectFiles, readFile } from "./files.js";
import { blobId, drive, PACKED_LIMIT, WORKSPACE_LIMIT, type Source, type SmallBackup, type Repository, type Tree, type Omission } from "./format.js";
import { check, escapeBytes, git } from "./git.js";
import { changes, discover, scanTree, type Checkout } from "./inventory.js";
import { changesIn, Contents } from "./objects.js";

type Inventory = Awaited<ReturnType<typeof discover>>;
type Scan = Awaited<ReturnType<typeof scanTree>>;
type Context = { inventory: Inventory; repo: Repository; objects: Set<string>; included: Set<string> };

function attempt(context: Context, contents: Contents, name: string, signal: AbortSignal) {
  const { repo } = context;
  const run = git(context.inventory.source.root, signal);
  const objects = new Set<string>(), included = new Set<string>();
  const omitted: Omission[] = [];
  const skip = (path: string, reason: Omission["reason"]) => {
    omitted.push({ repository: repo.id, tree: name, path, reason });
  };
  async function include(head: string) {
    if (context.included.has(head) || included.has(head)) return true;
    try {
      const ids = await contents.history(run, head, repo.bases, skip);
      if (!ids) return false;
      included.add(head);
      for (const id of ids) objects.add(id);
      return true;
    } catch {
      signal.throwIfAborted();
      skip("", "unreadable");
      return false;
    }
  }
  function accept() {
    signal.throwIfAborted();
    for (const id of objects) context.objects.add(id);
    for (const id of included) context.included.add(id);
    return omitted;
  }
  return { run, include, objects, skip, accept, contents };
}

function workingVersion(tree: Scan, { path, file }: Scan["files"][number], { contents, skip }: ReturnType<typeof attempt>) {
  if (typeof file === "string") { skip(path, file); return; }
  if (!file) return null;
  let bytes: Buffer;
  try { bytes = readFile(tree.root, path, file); }
  catch { skip(path, "unreadable"); return; }
  const oid = blobId(bytes, tree.head);
  if (!contents.add(oid, { type: "blob", bytes })) { skip(path, "workspace_limit"); return; }
  return { oid, mode: file.mode, kind: file.kind };
}

async function captureTree(repo: Repository, tree: Scan, part: ReturnType<typeof attempt>, signal: AbortSignal) {
  const { name, head, original } = tree;
  const { run, objects, include, skip, contents } = part;
  let files = tree.files, base = head;
  if (!await include(head)) {
    skip("", "history");
    const ancestor = repo.bases.length && await run(["merge-base", head, ...repo.bases]).catch(() => null);
    if (!ancestor) {
      for (const { path } of tree.files) skip(path, "dependency");
      return;
    }
    // Comparing the live index against the last shared commit also includes
    // the small files that were committed beside the excluded object.
    base = ancestor.toString().trim();
    files = await changes(tree.root, base, signal, skip);
  }
  const saved: Tree = { name, head: base, edits: [], ...(tree.main && { main: true }) };
  if (original && await include(original)) saved.original = original;
  let count = 0;
  for (const item of files) {
    const { path, index } = item;
    if (++count % 64 === 0) await setImmediate(undefined, { signal });
    signal.throwIfAborted();
    let staged = index;
    if (index) {
      const ids = [...new Set(index.filter(e => e.mode !== "160000").map(e => e.oid))];
      const loaded = await contents.importObjects(run, ids, (_, reason) => skip(path, reason)).catch(() => {
        signal.throwIfAborted();
        skip(path, "unreadable");
        return null;
      });
      if (loaded) for (const id of ids) objects.add(id);
      else staged = undefined;
    }
    const file = workingVersion(tree, item, part);
    if (file !== undefined) {
      saved.edits.push({ path, ...(staged && { index: staged }), file });
      continue;
    }
    // Even if the working copy won't fit, keep its independent staged version.
    if (staged) {
      const entry = staged.find(e => e.stage === 0 && e.mode !== "160000");
      saved.edits.push({ path, index: staged, file: entry ? { oid: entry.oid, kind: entry.mode === "120000" ? "link" : "file", mode: parseInt(entry.mode, 8) & 0o777 } : null });
    }
  }
  if (base !== head) check(isDeepStrictEqual(files, await changes(tree.root, base, signal, skip)));
  return saved;
}

async function branchFiles(repo: Repository, name: string, head: string, part: ReturnType<typeof attempt>) {
  const { run, contents, objects, skip } = part;
  skip("", "history");
  if (!repo.bases.length) return;
  const base = (await run(["merge-base", head, ...repo.bases])).toString().trim();
  const tree: Tree = { name, head: base, edits: [] };
  const changes = await run(["diff-tree", "--raw", "--no-abbrev", "--no-renames", "-r", "-z", base, head]);
  for (const { path: raw, mode, oid } of changesIn(changes)) {
    if (!isUtf8(raw)) { skip(escapeBytes(raw), "encoding"); continue; }
    const path = raw.toString();
    if (drive(path)) continue;
    if (mode === "000000") { tree.edits.push({ path, file: null, index: [] }); continue; }
    const index = [{ mode, oid, stage: 0 }];
    if (mode === "160000") { tree.edits.push({ path, file: null, index }); continue; }
    if (!await contents.importObjects(run, [oid], (_, reason) => skip(path, reason))) continue;
    objects.add(oid);
    tree.edits.push({ path, index, file: { oid, mode: parseInt(mode, 8) & 0o777, kind: mode === "120000" ? "link" : "file" } });
  }
  return tree;
}

function captureProject(root: string, head: string, signal: AbortSignal, contents: Contents) {
  const before = projectFiles(root, signal);
  const omitted: Omission[] = [], project: SmallBackup["project"] = [];
  for (const { path, file } of before) {
    signal.throwIfAborted();
    check(file);
    if (typeof file === "string") {
      omitted.push({ repository: "", tree: "project", path, reason: file });
      continue;
    }
    let bytes: Buffer;
    try { bytes = readFile(root, path, file); }
    catch { omitted.push({ repository: "", tree: "project", path, reason: "unreadable" }); continue; }
    const oid = blobId(bytes, head);
    if (contents.add(oid, { type: "blob", bytes })) project.push({ path, oid, kind: file.kind });
    else omitted.push({ repository: "", tree: "project", path, reason: "workspace_limit" });
  }
  check(isDeepStrictEqual(before, projectFiles(root, signal)));
  return { project, omitted };
}

async function collect(sources: Source[], projectRoot: string | undefined, signal: AbortSignal, limit: number) {
  let contents = new Contents(limit);
  const omitted: Omission[] = [], contexts: Context[] = [];
  const project: SmallBackup["project"] = [];
  function miss(repository: string, tree: string, reason: Omission["reason"]) {
    omitted.push({ repository, tree, path: "", reason: signal.aborted ? "timeout" : reason });
  }

  // Keep each tree's bytes provisional until that tree alone passes its
  // second scan. A retry must also return its space to the shared budget.
  async function capture(context: Context, descriptor: Checkout, first?: Scan) {
    for (let i = 0; i < 2 && !signal.aborted; i++) {
      try {
        const before = i === 0 && first ? first : await scanTree(descriptor, signal);
        const part = attempt(context, contents.fork(), before.name, signal);
        const saved = await captureTree(context.repo, before, part, signal);
        if (!isDeepStrictEqual(before, await scanTree(descriptor, signal))) continue;
        omitted.push(...before.omitted, ...part.accept());
        if (saved) context.repo.trees.push(saved);
        contents = part.contents;
        return;
      } catch {
        if (i === 1) return miss(context.repo.id, descriptor.name, "unreadable");
      }
    }
    miss(context.repo.id, descriptor.name, "unstable");
  }

  for (const source of sources) {
    try {
      const inventory = await discover(source, signal);
      const repo: Repository = { id: source.id, bases: [...source.bases], trees: [], branches: [], stashes: [], objects: [] };
      const context = { inventory, repo, objects: new Set<string>(), included: new Set<string>() };
      contexts.push(context);
      omitted.push(...inventory.omitted);
      for (const tree of inventory.trees) if (tree.main) await capture(context, tree);
    } catch { miss(source.id, "", "unreadable"); }
  }

  if (projectRoot) {
    try {
      const staged = contents.fork();
      const result = captureProject(projectRoot, contexts[0]?.inventory.trees[0]?.head ?? "", signal, staged);
      project.push(...result.project);
      omitted.push(...result.omitted);
      contents = staged;
    } catch { miss("", "project", "unreadable"); }
  }

  const linked = [];
  for (const context of contexts) {
    for (const descriptor of context.inventory.trees) {
      if (descriptor.main) continue;
      try { linked.push({ context, descriptor, first: await scanTree(descriptor, signal) }); }
      catch { miss(context.repo.id, descriptor.name, "unreadable"); }
    }
  }
  linked.sort((a, b) => Number(b.first.changed - a.first.changed));
  for (const { context, descriptor, first } of linked) await capture(context, descriptor, first);

  for (const context of contexts) {
    const { inventory, repo, objects } = context;
    const checked = await discover(inventory.source, signal).catch(() => undefined);
    if (!checked || !isDeepStrictEqual(checked, inventory)) miss(repo.id, "refs", "unstable");
    async function include(name: string, hash: string, branch = false) {
      if (context.included.has(hash)) return true;
      if (signal.aborted) { miss(repo.id, name, "timeout"); return false; }
      const part = attempt(context, contents.fork(), name, signal);
      try {
        const ok = await part.include(hash);
        const tree = !ok && branch ? await branchFiles(repo, name, hash, part) : undefined;
        omitted.push(...part.accept());
        if (tree) repo.trees.push(tree);
        if (ok || tree) contents = part.contents;
        return ok;
      } catch { miss(repo.id, name, "unreadable"); return false; }
    }
    for (const [name, hash] of inventory.branches) {
      if (repo.trees.some(tree => tree.name === name && tree.head !== hash)) continue;
      if (await include(name, hash, true)) repo.branches.push([name, hash]);
    }
    for (const [i, hash] of inventory.stashes.entries()) if (await include("stash@{" + i + "}", hash)) repo.stashes.push(hash);
    repo.objects = [...objects];
  }
  const repositories = contexts.map(context => context.repo);
  check(project.length || repositories.some(repo => repo.trees.length || repo.objects.length));
  return { project, repositories, omitted: [...new Map(omitted.map(o => [JSON.stringify(o), o])).values()], contents };
}

const compress = promisify(gzip);
async function pack({ project, repositories, omitted, contents }: Awaited<ReturnType<typeof collect>>, signal: AbortSignal) {
  const manifest = { version: 2 as const, project, repositories, omitted };
  const header = Buffer.from(JSON.stringify({ ...manifest, parts: [...contents.data].map(([id, p]) => [id, p.type, p.bytes.length]) }) + "\n");
  check(header.length <= WORKSPACE_LIMIT);
  const digest = createHash("sha256").update(header);
  const list = await compress(header, { level: 1 });
  const packed: Buffer[] = [list];
  await pipeline(function* () {
    for (const part of contents.data.values()) {
      digest.update(part.bytes);
      yield part.bytes;
    }
  }, createGzip({ level: 1 }), async chunks => {
    for await (const chunk of chunks) packed.push(chunk);
  }, { signal });
  return { ...manifest, madeAt: Date.now(), data: contents.data, fingerprint: digest.digest("hex"), headerBytes: list.length, packed: Buffer.concat(packed) };
}

export async function captureSmallBackup(sources: Source[], { wake, projectRoot }: { wake?: AbortSignal; projectRoot?: string } = {}): Promise<SmallBackup> {
  return withinBudget(wake, budget => captureBefore(sources, projectRoot, budget));
}

export async function captureBefore(sources: Source[], projectRoot: string | undefined, budget: Budget): Promise<SmallBackup> {
  budget.check();
  check(sources.length && new Set(sources.map(s => s.id)).size === sources.length);
  if (projectRoot) check(realpathSync(projectRoot) === projectRoot && sources.every(s =>
    s.root.startsWith(projectRoot + "/") && (s.workspaceRoot === projectRoot || projectRoot.startsWith(s.workspaceRoot + "/"))));
  // Leave the final 1.5 seconds for packing, encryption and storage.
  const remaining = Math.floor(budget.end - performance.now() - 1_500);
  check(remaining > 0);
  const collection = AbortSignal.any([budget.signal, AbortSignal.timeout(remaining)]);
  const capture = async (limit: number) => pack(await collect(sources, projectRoot, collection, limit), budget.signal);
  let result = await capture(WORKSPACE_LIMIT);
  if (result.packed.length > PACKED_LIMIT) {
    result = await capture(WORKSPACE_LIMIT - (result.packed.length - PACKED_LIMIT) - 4096);
    check(result.packed.length <= PACKED_LIMIT);
  }
  budget.check();
  return result;
}
