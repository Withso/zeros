import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, open, rename, rm, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { CLOUD_ENVIRONMENT_LIMITS, isCloudEnvironmentPath, type CloudEnvironmentSeedError, type CloudWorkspaceEnvironment } from "@zeros/protocol/cloud-v2-relay";
import { CheckedFiles, descriptorPath } from "./checked-files";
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

async function save(directory: FileHandle, journal: Journal): Promise<void> {
  const temporary = `${descriptorPath(directory)}/${randomUUID()}`;
  const file = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await file.writeFile(JSON.stringify(journal)); await file.sync(); }
  finally { await file.close(); }
  await rename(temporary, `${descriptorPath(directory)}/manifest.json`);
  await directory.sync();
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

async function indexLock(scope: WorkspaceScope, action: (assertOwned: () => Promise<void>) => Promise<void>): Promise<void> {
  const git = commandRunner(scope.root);
  const index = (await git("git", ["rev-parse", "--path-format=absolute", "--git-path", "index"])).stdout.replace(/\n$/, "");
  if (!isAbsolute(index) || index.includes("\0")) throw new Error("The environment index lock is unavailable.");
  const directory = await mkdtemp(join(dirname(index), "zeros-environment-")), privateLock = join(directory, "lock"), publicLock = `${index}.lock`;
  const file = await open(privateLock, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  const owner = await file.stat();
  let acquired = false;
  try {
    await link(privateLock, publicLock); acquired = true;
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
  environment: CloudWorkspaceEnvironment | undefined, signal: AbortSignal): Promise<number> {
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
      for (const entry of journal.files) {
        signal.throwIfAborted();
        const content = desired.get(entry.path);
        desired.delete(entry.path);
        const digest = content === undefined ? undefined : contentDigest(content);
        // A sidecar distinguishes Settings removals from user deletions and keeps old journals readable.
        const marker = `${descriptorPath(state)}/retired-${entry.alias}`;
        const removedBySettings = content !== undefined && (await noEntry(marker))?.isFile();
        if (!removedBySettings && digest === entry.sha256) continue;
        const discardMarker = async () => {
          await unlink(marker);
          await state.sync();
        };
        const keepReplacement = async () => {
          delete entry.sha256;
          await save(state, journal);
          await discardMarker();
          kept++;
        };
        let parent: FileHandle | undefined;
        try {
          parent = await openDirectoryNoFollow(dirname(scope.path(entry.path)));
          if (!parent) { if (content !== undefined) kept++; continue; }
          const target = `${descriptorPath(parent)}/${basename(entry.path)}`;
          const file = await open(target, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
            if (["ENOENT", "ELOOP", "EISDIR", "ENXIO", "EACCES"].includes(error.code ?? "")) return undefined;
            throw error;
          });
          if (!file) {
            const existing = await noEntry(target);
            if (removedBySettings && !existing && await eligible(entry.path)) {
              const stage = await mkdtemp(join(descriptorPath(state), "reload-")), staged = join(stage, "entry");
              try {
                const output = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
                try { await output.writeFile(content); await output.sync(); } finally { await output.close(); }
                await checked.assertDescriptor(parent);
                await assertOwned();
                signal.throwIfAborted();
                const linked = await link(staged, target).then(() => true, error => {
                  if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
                  throw error;
                });
                if (linked) {
                  await parent.sync();
                  entry.sha256 = digest;
                  await save(state, journal);
                  await discardMarker();
                } else await keepReplacement();
              } finally { await rm(stage, { recursive: true, force: true }); }
            } else {
              if (removedBySettings && existing) await keepReplacement();
              else if (content !== undefined || existing) kept++;
            }
            continue;
          }
          try {
            if (removedBySettings) {
              await keepReplacement();
              continue;
            }
            const info = await file.stat();
            if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.size > CLOUD_ENVIRONMENT_LIMITS.fileBytes ||
                bytesDigest(await readBounded(file, CLOUD_ENVIRONMENT_LIMITS.fileBytes)) !== entry.sha256) { kept++; continue; }
            if (!await eligible(entry.path)) { kept++; continue; }
            await checked.assertDescriptor(parent);
            await assertOwned();
            const latest = await noEntry(target);
            if (!latest || !owns(info, latest) || latest.nlink !== 1 || latest.ctimeMs !== info.ctimeMs || latest.mtimeMs !== info.mtimeMs) { kept++; continue; }
            signal.throwIfAborted();
            if (content === undefined) {
              if (await retire(target, info)) {
                await parent.sync();
                const proof = await open(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
                try { await proof.sync(); } finally { await proof.close(); }
                await state.sync();
              } else kept++;
            } else {
              const bytes = Buffer.from(content);
              await file.writeFile(bytes);
              await file.truncate(bytes.length);
              await file.sync();
              entry.sha256 = digest;
              await save(state, journal);
            }
          } finally { await file.close(); }
        } catch (error) {
          if (error instanceof NoFollowRefusal || error instanceof EnvironmentSeedError && error.code === "cloud_environment_seed_uncertain") kept++;
          else throw error;
        } finally { await parent?.close(); }
      }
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
  if (journal.files.some(file => file.sha256 === undefined)) return refused("seed_journal_invalid");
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
        if (bytesDigest(await readBounded(file, CLOUD_ENVIRONMENT_LIMITS.fileBytes)) !== entry.sha256) return refused("seed_target_modified");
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
