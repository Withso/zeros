import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { CLOUD_ENVIRONMENT_LIMITS, isCloudEnvironmentPath, type CloudEnvironmentSeedError, type CloudWorkspaceEnvironment } from "@zeros/protocol/cloud-v2-relay";
import { CheckedFiles, descriptorPath, tryFilePublication } from "./checked-files";
import { NoFollowRefusal, openDirectoryNoFollow } from "../sharing/no-follow";
import type { CloudV2BootCleanRefusal } from "@zeros/protocol/cloud-v2-relay";
import { commandRunner } from "./commands";
import type { WorkspaceScope } from "./scope";

const SEED_DIRECTORY = "environment-seed";
const fileSchema = z.object({ path: z.string().refine(isCloudEnvironmentPath), alias: z.string().uuid(),
  phase: z.enum(["preparing", "prepared", "publishing", "complete"]),
  dev: z.number().int().nonnegative().optional(), ino: z.number().int().nonnegative().optional(),
  /** Version 2: SHA-256 (hex) of the exact bytes seeded here, the removal proof. dev/ino only make publishing crash-safe. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict();
const journalSchema = z.object({ version: z.union([z.literal(1), z.literal(2)]), workspace: z.string(), versionId: z.string().uuid(), repositoryId: z.string(),
  complete: z.boolean(), files: z.array(fileSchema).max(16),
}).strict();
type Journal = z.infer<typeof journalSchema>;
type Entry = Journal["files"][number];
const inode = { dev: z.number().int().nonnegative(), ino: z.number().int().nonnegative() };
const reloadIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("replace"), ...inode, sha256: z.string().regex(/^[0-9a-f]{64}$/), restore: z.boolean() }),
  z.object({ kind: z.literal("remove"), ...inode }),
  z.object({ kind: z.literal("removed") }),
]);
type ReloadIntent = z.infer<typeof reloadIntentSchema>;
const bytesDigest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
/** The exact bytes seedEnvironment writes for this content (Buffer.from(content)). */
const contentDigest = (content: string) => bytesDigest(Buffer.from(content));
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
const noEntry = async (path: string) => lstat(path).catch(error => { if (missing(error)) return undefined; throw error; });
const owns = (entry: Pick<Entry, "dev" | "ino">, info: { dev: number; ino: number }) => entry.dev === info.dev && entry.ino === info.ino;

export class EnvironmentSeedError extends Error {
  constructor(readonly code: CloudEnvironmentSeedError) { super("The cloud environment could not be prepared."); }
}
const refuse = (code: CloudEnvironmentSeedError): never => { throw new EnvironmentSeedError(code); };

async function readBounded(file: FileHandle, maximum: number): Promise<Buffer> {
  const before = await file.stat();
  if (!before.isFile() || before.size > maximum) return refuse("cloud_environment_seed_uncertain");
  const buffer = Buffer.alloc(before.size + 1);
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  const after = await file.stat();
  if (offset !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs)
    return refuse("cloud_environment_seed_uncertain");
  return buffer.subarray(0, offset);
}

// Recovery may reopen a captured entry after the worker restarts. A symlink,
// an oversized file or a changing read is user content, never replacement proof.
async function matchesSeed(path: string, identity: Pick<Stats, "dev" | "ino">, digest: string | undefined, held?: FileHandle): Promise<boolean> {
  if (!digest) return false;
  const file = held ?? await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: NodeJS.ErrnoException) => {
      if (["ENOENT", "ELOOP", "EACCES", "ENXIO"].includes(error.code ?? "")) return undefined;
      throw error;
    });
  if (!file) return false;
  try {
    if (!owns(identity, await file.stat())) return false;
    return bytesDigest(await readBounded(file, CLOUD_ENVIRONMENT_LIMITS.fileBytes)) === digest;
  } catch (error) {
    if (error instanceof EnvironmentSeedError) return false;
    throw error;
  } finally { if (!held) await file.close(); }
}

async function save(directory: FileHandle, journal: Journal | ReloadIntent, name = "manifest.json"): Promise<void> {
  const temporary = `${descriptorPath(directory)}/${randomUUID()}`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(journal)); await file.sync(); }
  finally { await file.close(); }
  await rename(temporary, `${descriptorPath(directory)}/${name}`);
  await directory.sync();
}

async function readReloadIntent(path: string): Promise<ReloadIntent | undefined> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (!missing(error)) throw error; });
  if (!file) return;
  try {
    const parsed = reloadIntentSchema.safeParse(JSON.parse((await readBounded(file, 1024)).toString("utf8")));
    if (!parsed.success) return refuse("cloud_environment_seed_uncertain");
    return parsed.data;
  } catch (error) { if (error instanceof SyntaxError) return refuse("cloud_environment_seed_uncertain"); throw error; }
  finally { await file.close(); }
}

async function retire(path: string, identity: Pick<Entry, "dev" | "ino">): Promise<boolean> {
  const privateDirectory = await mkdtemp(join(dirname(path), "retired-")), captured = join(privateDirectory, "entry");
  try {
    await rename(path, captured);
    if (owns(identity, await lstat(captured))) { await unlink(captured); return true; }
    await link(captured, path).catch(() => {});
  } catch (error) { if (!missing(error)) throw error; }
  finally { await rmdir(privateDirectory).catch(() => {}); }
  return false;
}

async function recoverIndexLock(index: string, publicLock: string): Promise<boolean> {
  const owner = await noEntry(publicLock);
  if (!owner?.isFile() || owner.nlink !== 2 || owner.uid !== process.getuid?.() || owner.size !== 0) return false;
  for (const name of await readdir(dirname(index))) {
    const match = /^zeros-environment-(\d{1,10})-[a-zA-Z0-9]{6}$/.exec(name);
    const pid = match ? Number(match[1]) : 0;
    if (pid < 1 || pid > 2_147_483_647) continue;
    try { process.kill(pid, 0); continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
    const directory = join(dirname(index), name);
    const handle = await openDirectoryNoFollow(directory).catch(error => {
      if (!(error instanceof NoFollowRefusal)) throw error;
    });
    if (!handle) continue;
    try {
      const privateLock = `${descriptorPath(handle)}/lock`;
      const proof = await noEntry(privateLock);
      if (!proof?.isFile() || !owns(owner, proof)) continue;
      const current = await noEntry(publicLock);
      if (!current || !owns(owner, current)) return false;
      if (!await retire(publicLock, owner)) return false;
      await unlink(privateLock);
      await rmdir(directory).catch(() => {});
      return true;
    } finally { await handle.close(); }
  }
  return false;
}

async function indexLock(scope: WorkspaceScope, action: (assertOwned: () => Promise<void>) => Promise<void>): Promise<void> {
  const git = commandRunner(scope.root);
  const index = (await git("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"])).stdout.replace(/\n$/, "");
  if (!isAbsolute(index) || index.includes("\0")) throw new Error("The environment index lock is unavailable.");
  const directory = await mkdtemp(join(dirname(index), `zeros-environment-${process.pid}-`)), privateLock = join(directory, "lock"), publicLock = `${index}.lock`;
  const file = await open(privateLock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const owner = await file.stat();
  let acquired = false;
  try {
    try { await link(privateLock, publicLock); }
    catch (error) {
      // A killed worker leaves two links to its lock inode. A Git lock
      // without that proof, or an owner that is still alive, stays in place.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !await recoverIndexLock(index, publicLock)) throw error;
      await link(privateLock, publicLock);
    }
    acquired = true;
    await action(async () => { if (!owns(owner, await lstat(publicLock))) throw new Error("The environment index lock changed."); });
  } finally {
    if (acquired) await retire(publicLock, owner);
    await file.close();
    await retire(privateLock, owner);
    await rmdir(directory).catch(() => {});
  }
}

/** The journal is durable before each irreversible step. A crash after link
 * intent cannot prove an absent file was never published: it may have been
 * deleted by the user. Only a captured inode can settle that uncertainty. */
export async function seedEnvironment(scope: WorkspaceScope, stateDirectory: string, environment: CloudWorkspaceEnvironment | undefined, signal: AbortSignal): Promise<void> {
  const check = () => { if (signal.aborted) throw new Error("Environment preparation was cancelled."); };
  check();
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 });
  const state = await open(stateDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let directory: FileHandle | undefined;
  try {
    const path = `${descriptorPath(state)}/${SEED_DIRECTORY}`;
    if (!environment && !await noEntry(path)) return;
    await mkdir(path, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
    directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    await state.sync();
    const stored = await open(`${descriptorPath(directory)}/manifest.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => { if (missing(error)) return undefined; throw error; });
    let journal: Journal | undefined;
    if (stored) {
      try {
        const parsed = journalSchema.safeParse(JSON.parse((await readBounded(stored, 32 * 1024)).toString("utf8")));
        if (!parsed.success) return refuse("cloud_environment_seed_uncertain");
        journal = parsed.data;
      } catch (error) { if (error instanceof EnvironmentSeedError) throw error; return refuse("cloud_environment_seed_uncertain"); }
      finally { await stored.close(); }
    }
    if (!environment || (journal && (journal.workspace !== scope.key || journal.versionId !== environment.versionId || journal.repositoryId !== environment.repositoryId ||
      JSON.stringify(journal.files.map(file => file.path)) !== JSON.stringify(environment.files.map(file => file.path))))) return refuse("cloud_environment_pin_changed");
    // Seed proof v2: the digest of each configured file's content, never of what is on disk. A version-1
    // journal for this same pin is upgraded in place; the files themselves are left exactly as they are.
    if (journal && journal.version === 1) {
      journal = { ...journal, version: 2, files: journal.files.map((file, index) => ({ ...file, sha256: contentDigest(environment.files[index]!.content) })) };
      if (journal.complete) await save(directory, journal);
    }
    if (journal?.complete) {
      if (journal.files.some(file => file.phase !== "complete")) return refuse("cloud_environment_seed_uncertain");
      return;
    }
    const files = new CheckedFiles(scope);
    const parent = async (relative: string): Promise<FileHandle> => {
      let handle = await open(scope.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        for (const part of relative.split("/").slice(0, -1)) {
          check(); await files.assertDescriptor(handle);
          const child = `${descriptorPath(handle)}/${part}`;
          await mkdir(child, { mode: 0o700 }).catch(error => { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; });
          const next = await open(child, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
            .catch(() => refuse("cloud_environment_path_conflict"));
          await handle.sync(); await handle.close(); handle = next;
          if (await noEntry(`${descriptorPath(handle)}/.git`)) return refuse("cloud_environment_path_conflict");
        }
        await files.assertDescriptor(handle);
        return handle;
      } catch (error) { await handle.close(); throw error; }
    };
    const git = commandRunner(scope.root);
    const eligible = async (relative: string) => {
      const tracked = await git("git", ["ls-files", "--cached", "-z", "--", `:(literal)${relative}`], { readOnly: true });
      if (tracked.stdout) return refuse("cloud_environment_path_untracked_required");
      const ignored = await git("git", ["check-ignore", "--quiet", "--", relative], { readOnly: true, allowExitCodes: [1] });
      if (ignored.code !== 0) return refuse("cloud_environment_path_ignored_required");
    };
    await indexLock(scope, async assertOwned => {
      check();
      // Refuse the complete selection before publishing any of its files.
      for (const file of environment.files) {
        const entry = journal?.files.find(value => value.path === file.path);
        if (entry?.phase === "complete") continue;
        const held = await parent(file.path);
        try {
          await eligible(file.path);
          const target = await noEntry(`${descriptorPath(held)}/${basename(file.path)}`);
          if (target && !(entry?.phase === "publishing" && target.isFile() && owns(entry, target))) return refuse("cloud_environment_path_conflict");
        } finally { await held.close(); }
      }
      journal ??= { version: 2, workspace: scope.key, versionId: environment.versionId, repositoryId: environment.repositoryId, complete: false,
        files: environment.files.map(file => ({ path: file.path, alias: randomUUID(), phase: "preparing", sha256: contentDigest(file.content) })) };
      await save(directory!, journal);
      for (let i = 0; i < journal.files.length; i++) {
        check();
        const entry = journal.files[i]!;
        const alias = `${descriptorPath(directory!)}/${entry.alias}`;
        if (entry.phase === "complete") { await retire(alias, entry); continue; }
        if (entry.dev === undefined || entry.ino === undefined) {
          const stage = await open(alias, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
            .catch(error => { if ((error as NodeJS.ErrnoException).code === "EEXIST") return refuse("cloud_environment_seed_uncertain"); throw error; });
          try { const info = await stage.stat(); entry.dev = info.dev; entry.ino = info.ino; await stage.sync(); await save(directory!, journal); }
          finally { await stage.close(); }
        }
        const stage = await open(alias, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          .catch(() => refuse("cloud_environment_seed_uncertain"));
        try {
          const info = await stage.stat();
          if (!info.isFile() || !owns(entry, info)) return refuse("cloud_environment_seed_uncertain");
          if (entry.phase === "preparing") {
            if (info.nlink !== 1) return refuse("cloud_environment_seed_uncertain");
            const bytes = Buffer.from(environment.files[i]!.content);
            await stage.writeFile(bytes); await stage.truncate(bytes.length); await stage.sync();
            entry.phase = "prepared"; await save(directory!, journal);
          }
          if (entry.phase === "prepared" && (info.nlink !== 1 || !(await readBounded(stage, 64 * 1024)).equals(Buffer.from(environment.files[i]!.content))))
            return refuse("cloud_environment_seed_uncertain");
        } finally { await stage.close(); }
        const held = await parent(entry.path), target = `${descriptorPath(held)}/${basename(entry.path)}`;
        try {
          check(); await files.assertDescriptor(held); await eligible(entry.path); await assertOwned();
          if (entry.phase === "publishing") {
            const captured = await noEntry(target);
            if (!captured?.isFile() || !owns(entry, captured)) return refuse("cloud_environment_seed_uncertain");
          } else {
            if (await noEntry(target)) return refuse("cloud_environment_path_conflict");
            entry.phase = "publishing"; await save(directory!, journal);
            if (signal.aborted) { entry.phase = "prepared"; await save(directory!, journal); check(); }
            await files.assertDescriptor(held); await assertOwned();
            if (signal.aborted) { entry.phase = "prepared"; await save(directory!, journal); check(); }
            await link(alias, target).catch(error => { if ((error as NodeJS.ErrnoException).code === "EEXIST") return refuse("cloud_environment_path_conflict"); throw error; });
            if (!owns(entry, await lstat(target))) return refuse("cloud_environment_seed_uncertain");
          }
          await held.sync();
          entry.phase = "complete"; await save(directory!, journal);
          await retire(alias, entry);
        } finally { await held.close(); }
      }
      check(); journal.complete = true; await save(directory!, journal);
    });
  } finally { await directory?.close(); await state.close(); }
}

/** Keep boot proof readable by older runtimes while updating the file digests
 * used by checkpointing and by the shared-execution cutover. */
export async function reloadSeededEnvironment(scope: WorkspaceScope, stateDirectory: string,
  environment: CloudWorkspaceEnvironment | undefined, signal: AbortSignal, admit?: () => Promise<() => void>): Promise<number> {
  const state = await openDirectoryNoFollow(join(stateDirectory, SEED_DIRECTORY));
  if (!state) return environment?.files.length ?? 0;
  const desired = new Map(environment?.files.map(file => [file.path, file.content]));
  try {
    const stored = await open(`${descriptorPath(state)}/manifest.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(error => {
        if (missing(error) || (error as NodeJS.ErrnoException).code === "ELOOP") return refuse("cloud_environment_seed_uncertain");
        throw error;
      });
    let journal: Journal;
    try {
      const parsed = journalSchema.safeParse(JSON.parse((await readBounded(stored, 32 * 1024)).toString("utf8")));
      if (!parsed.success) return refuse("cloud_environment_seed_uncertain");
      journal = parsed.data;
    } catch (error) { if (error instanceof SyntaxError) return refuse("cloud_environment_seed_uncertain"); throw error; }
    finally { await stored.close(); }
    if (!journal.complete || journal.version !== 2 || journal.workspace !== scope.key ||
        (environment && environment.repositoryId !== journal.repositoryId)) return refuse("cloud_environment_seed_uncertain");
    if (!journal.files.length) return desired.size;
    const git = commandRunner(scope.root), checked = new CheckedFiles(scope);
    const eligible = async (path: string) => {
      const tracked = await git("git", ["ls-files", "--cached", "-z", "--", `:(literal)${path}`], { readOnly: true });
      const ignored = await git("git", ["check-ignore", "--quiet", "--", path], { readOnly: true, allowExitCodes: [1] });
      return !tracked.stdout && ignored.code === 0;
    };
    let kept = 0;
    await indexLock(scope, async assertOwned => {
      const leave = await admit?.();
      try {
        for (const entry of journal.files) {
          signal.throwIfAborted();
          const content = desired.get(entry.path);
          desired.delete(entry.path);
          const digest = content === undefined ? undefined : contentDigest(content);
          // Keep the boot journal format readable by older workers. The sidecar
          // ties an interrupted publication or removal to a specific inode.
          const intentName = `reload-${entry.alias}.json`;
          const intentPath = `${descriptorPath(state)}/${intentName}`, staged = `${descriptorPath(state)}/reload-${entry.alias}`;
          let intent = await readReloadIntent(intentPath);
          const discard = async (path: string) => {
            await unlink(path).catch(error => { if (!missing(error)) throw error; });
            await state.sync();
          };
          const saveIntent = (next: ReloadIntent) => save(state, next, intentName);
          const keepReplacement = async () => {
            delete entry.sha256;
            await save(state, journal);
            await discard(intentPath);
            kept++;
          };
          if (!intent && digest === entry.sha256) { if (await noEntry(staged)) await discard(staged); continue; }
          let parent: FileHandle | undefined, releaseFile: (() => void) | undefined;
          try {
            parent = await openDirectoryNoFollow(dirname(scope.path(entry.path)));
            if (!parent) { if (content !== undefined) kept++; continue; }
            const name = basename(entry.path);
            releaseFile = await tryFilePublication(parent, name);
            // Recheck the saved bytes on the next poll before deciding to keep the file.
            if (!releaseFile) throw new Error("A file save is in progress.");
            const target = `${descriptorPath(parent)}/${name}`;
            const previousPath = staged + "-previous", displacedPath = staged + "-displaced";
            const linkIfAbsent = async (source: string) => {
              try { await link(source, target); return true; }
              catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
            };
            // The staged link is the publication point. Check the captured inode *after* it:
            // an already-open shell writer can still finish between capture and publication.
            // Both captures survive a crash and are retired only after the target is durable.
            const reconcile = async (replacement: Extract<ReloadIntent, { kind: "replace" }>, held?: FileHandle) => {
              const previous = await noEntry(previousPath);
              if (!previous) return;
              const current = await noEntry(target);
              if (!owns(replacement, previous)) {
                let displaced = await noEntry(displacedPath);
                if ((!displaced || owns(previous, displaced)) && current && owns(replacement, current) &&
                    !await matchesSeed(previousPath, previous, entry.sha256, held)) {
                  // Reserve a non-directory destination so a concurrent directory swap stays in place.
                  if (!displaced) await link(previousPath, displacedPath);
                  await state.sync();
                  await rename(target, displacedPath).catch(error => {
                    if (!missing(error) && (error as NodeJS.ErrnoException).code !== "ENOTDIR" && (error as NodeJS.ErrnoException).code !== "EISDIR") throw error;
                  });
                  await state.sync();
                  displaced = await noEntry(displacedPath);
                }
                if (displaced && !owns(previous, displaced) && !await matchesSeed(displacedPath, replacement, replacement.sha256))
                  await linkIfAbsent(displacedPath); // A newer shell save won the rollback race.
                await linkIfAbsent(previousPath);
                await parent!.sync();
                if (displaced) await discard(displacedPath);
              }
              await parent!.sync();
              await discard(previousPath);
            };
            if (intent?.kind === "replace") await reconcile(intent);
            const current = await noEntry(target);
            const captured = await noEntry(staged);
            if (intent?.kind === "remove") {
              if (captured && !owns(intent, captured)) return refuse("cloud_environment_seed_uncertain");
              if (captured) {
                await parent.sync();
                intent = { kind: "removed" };
                await saveIntent(intent);
              } else {
                await discard(intentPath);
                intent = undefined;
              }
            }
            if (intent?.kind === "replace") {
              if (current && owns(intent, current)) {
                await parent.sync();
                entry.sha256 = intent.sha256;
                await save(state, journal);
                await discard(intentPath);
                intent = undefined;
              } else if (intent.restore) {
                intent = { kind: "removed" };
                await saveIntent(intent);
              } else {
                await discard(intentPath);
                intent = undefined;
              }
            }
            if (captured) await discard(staged);
            const removedBySettings = intent?.kind === "removed";
            if (removedBySettings && current) { await keepReplacement(); continue; }
            if (removedBySettings ? content === undefined : digest === entry.sha256) continue;
            const publish = async (previous: Stats | undefined, verifyTarget: () => Promise<boolean>, held?: FileHandle) => {
              const restore = previous === undefined;
              let replacement: Extract<ReloadIntent, { kind: "replace" }>;
              const output = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
              try {
                await output.writeFile(content!);
                const info = await output.stat();
                if (previous) {
                  if (info.gid !== previous.gid) {
                    try { await output.chown(previous.uid, previous.gid); }
                    catch (error) { if ((error as NodeJS.ErrnoException).code === "EPERM") return false; throw error; }
                  }
                  await output.chmod(previous.mode & 0o777);
                }
                await output.sync();
                replacement = { kind: "replace", sha256: digest!, dev: info.dev, ino: info.ino, restore };
                await saveIntent(replacement);
              } finally { await output.close(); }
              await checked.assertDescriptor(parent!);
              await assertOwned();
              signal.throwIfAborted();
              if (!await verifyTarget()) return false;
              if (previous && held) {
                await link(staged, previousPath);
                try {
                  try { await rename(target, previousPath); }
                  catch (error) {
                    if (missing(error) || ["ENOTDIR", "EISDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
                    throw error;
                  }
                  await state.sync();
                  if (!owns(previous, await lstat(previousPath))) return false;
                  if (!await linkIfAbsent(staged)) return false;
                } finally { await reconcile(replacement, held); }
                const published = await noEntry(target);
                if (!published || !owns(replacement, published)) return false;
              } else if (!await linkIfAbsent(staged)) return false;
              await parent!.sync();
              entry.sha256 = digest;
              await save(state, journal);
              await discard(staged);
              await discard(intentPath);
              return true;
            };
            if (removedBySettings) {
              if (!await eligible(entry.path)) { kept++; continue; }
              if (!await publish(undefined, async () => !await noEntry(target))) {
                await discard(staged);
                await keepReplacement();
              }
              continue;
            }
            const file = await open(target, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
              if (["ENOENT", "ELOOP", "EISDIR", "ENXIO", "EACCES"].includes(error.code ?? "")) return undefined;
              throw error;
            });
            if (!file) {
              if (content !== undefined || await noEntry(target)) kept++;
              continue;
            }
            try {
              const info = await file.stat();
              if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.size > CLOUD_ENVIRONMENT_LIMITS.fileBytes ||
                  bytesDigest(await readBounded(file, CLOUD_ENVIRONMENT_LIMITS.fileBytes)) !== entry.sha256) { kept++; continue; }
              if (!await eligible(entry.path)) { kept++; continue; }
              const unchanged = async () => {
                const latest = await noEntry(target);
                return !!latest && owns(info, latest) && latest.nlink === 1 && latest.ctimeMs === info.ctimeMs && latest.mtimeMs === info.mtimeMs;
              };
              if (content === undefined) {
                await saveIntent({ kind: "remove", dev: info.dev, ino: info.ino });
                await checked.assertDescriptor(parent);
                await assertOwned();
                signal.throwIfAborted();
                if (!await unchanged()) { await discard(intentPath); kept++; continue; }
                await rename(target, staged);
                if (!owns(info, await lstat(staged))) {
                  await link(staged, target);
                  await discard(staged);
                  await discard(intentPath);
                  kept++;
                  continue;
                }
                await parent.sync();
                await saveIntent({ kind: "removed" });
                await discard(staged);
              } else if (!await publish(info, unchanged, file)) {
                await discard(staged);
                await discard(intentPath);
                kept++;
              }
            } finally { await file.close(); }
          } catch (error) {
            if (error instanceof NoFollowRefusal || error instanceof EnvironmentSeedError && error.code === "cloud_environment_seed_uncertain") kept++;
            else throw error;
          } finally { releaseFile?.(); await parent?.close(); }
        }
      } finally { leave?.(); }
    });
    return kept + desired.size;
  } finally { await state.close(); }
}

export type LegacyRemoval = "none" | "removed" | "refused";

/** Team sharing slice D (wire Q-D2): the first activated boot removes the
 * Creator's seeded files from the shared checkout, using this journal's proof.
 * Each published file goes only if its path, walked without following any
 * link, still names the journal's exact inode as a regular file. An unfinished
 * or unreadable journal, or a replaced, symlinked or foreign file refuses the
 * whole removal and keeps every byte and the journal. Already deleted files
 * are gone. Afterwards the private seed directory (journal, aliases) goes. */
export async function removeSeededEnvironment(root: string, stateDirectory: string, note: (refusal: CloudV2BootCleanRefusal) => void = () => {}): Promise<LegacyRemoval> {
  // Every ancestor of the state and checkout paths is walked without following links (sharing/no-follow).
  let state: FileHandle | undefined, seed: FileHandle | undefined;
  const refused = (refusal: CloudV2BootCleanRefusal): LegacyRemoval => { note(refusal); return "refused"; };
  try {
    state = await openDirectoryNoFollow(stateDirectory);
    if (!state) return "none";
    seed = await open(`${descriptorPath(state)}/${SEED_DIRECTORY}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(error => { if (missing(error)) return undefined; throw ["ELOOP", "ENOTDIR"].includes(error.code) ? new NoFollowRefusal("linked") : error; });
    if (!seed) return "none";
    return await removeSeededFiles(root, state, seed, refused);
  } catch (error) {
    return refused(error instanceof NoFollowRefusal ? (error.kind === "linked" ? "state_dir_linked" : "state_dir_foreign") : "io_error");
  }
  finally { await seed?.close().catch(() => {}); await state?.close().catch(() => {}); }
}

async function removeSeededFiles(root: string, state: FileHandle, seed: FileHandle, refused: (refusal: CloudV2BootCleanRefusal) => LegacyRemoval): Promise<LegacyRemoval> {
  let journal: Journal;
  try {
    const stored = await open(`${descriptorPath(seed)}/manifest.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const parsed = journalSchema.safeParse(JSON.parse((await readBounded(stored, 32 * 1024)).toString("utf8")));
      if (!parsed.success) return refused("seed_journal_invalid");
      journal = parsed.data;
    } finally { await stored.close(); }
  } catch { return refused("seed_journal_invalid"); }
  // Seed proof v2: a version-1 journal's inode proof does not survive a Stop/Start; one legacy Start/Stop upgrades it.
  if (journal.version === 1) return refused("seed_journal_outdated");
  if (!journal.complete || journal.files.some(file => file.phase !== "complete")) return refused("seed_journal_incomplete");
  // Each target's parent, opened component by component without following links.
  // Each target's parent through the one root-anchored walk: no link anywhere, and nothing below the first
  // user-owned directory (the checkout's nested parents included) belongs to anyone else (J-S1).
  const parentOf = (relative: string): Promise<FileHandle | undefined> => openDirectoryNoFollow(join(root, dirname(relative)));
  const targets: Array<{ entry: Entry; held: FileHandle; identity?: { dev: number; ino: number } }> = [];
  try {
    for (const entry of journal.files) {
      const held = await parentOf(entry.path);
      if (!held) continue;   // its directory is gone: so is the file
      const target = { entry, held } as (typeof targets)[number];
      targets.push(target);
      // The exact bytes, read through the held parent without following a link: a regular file of this user whose digest is the seeded one.
      const file = await open(`${descriptorPath(held)}/${basename(entry.path)}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        .catch(error => { if (missing(error)) return undefined; if (["ELOOP", "ENXIO", "EISDIR"].includes(error.code)) return null; throw error; });
      if (file === undefined) continue;
      if (file === null) return refused("seed_target_not_regular");
      try {
        const info = await file.stat();
        if (!info.isFile()) return refused("seed_target_not_regular");
        if (info.uid !== process.getuid?.()) return refused("checkout_foreign");
        if (info.size > CLOUD_ENVIRONMENT_LIMITS.fileBytes) return refused("seed_target_modified");
        const intent = await readReloadIntent(`${descriptorPath(seed)}/reload-${entry.alias}.json`);
        const digest = bytesDigest(await readBounded(file, CLOUD_ENVIRONMENT_LIMITS.fileBytes));
        if (intent?.kind === "removed" || intent?.kind === "remove" && !owns(intent, info))
          return refused("seed_target_modified");
        if (digest !== entry.sha256 &&
            !(intent?.kind === "replace" && digest === intent.sha256 && owns(intent, info))) return refused("seed_target_modified");
        target.identity = { dev: info.dev, ino: info.ino };
      } finally { await file.close(); }
    }
    // Removed only while each is still the file read above (an inode checked within this boot only).
    for (const { entry, held, identity } of targets) if (identity) await retire(`${descriptorPath(held)}/${basename(entry.path)}`, identity);
    for (const { entry, held, identity } of targets) {
      const left = identity && await noEntry(`${descriptorPath(held)}/${basename(entry.path)}`);
      if (left && owns(identity, left)) return refused("io_error");
    }
  } catch (error) {
    return refused(error instanceof NoFollowRefusal ? (error.kind === "linked" ? "checkout_linked" : "checkout_foreign") : "io_error");
  }
  finally { await Promise.all(targets.map(({ held }) => held.close().catch(() => {}))); }
  try { await rm(`${descriptorPath(state)}/${SEED_DIRECTORY}`, { recursive: true, force: true }); } catch { return refused("io_error"); }
  return "removed";
}
