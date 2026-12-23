import type Database from "better-sqlite3";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeSync } from "node:fs";
import type { Installation } from "./installation";
import { duringUpdate, openUpdate } from "./update-gate";
import path from "node:path";
import { closeZerosDbStrict, DatabaseCloseUncertainError, isZerosDbOpen, openZerosDb, zerosDbFile } from "../db/database";
import { zerosDataDir, zerosDesignWorkspacesRoot, zerosLocalLogDir, zerosStateRoot, zerosWorkspacesRoot } from "../db/paths";
import { hostGitEnvironment, setHostGitEnvironment } from "../git/host-git-environment";
import { HostLedgerMismatchError, HostLedgerMissingError, openHostStateDb, preflightHostLedger, readHostLedgerId } from "./host-db";
import { localWindowsPath, publishWindowsLedger } from "./windows-profile";
import { acquireHostProfileLock } from "./profile-lock";
import { claimProfile, type ProfileOwnership } from "../profile-owner";
import {
  applyHostProfile,
  assertHostProfileIsolated,
  assertHostProfilePathsSafe,
  assertNoDesktopOverlap,
  captureDesktopRoots,
  canonicalHostPath,
  HostProfileError,
  hostProfileEnv,
  hostProfileLayout,
  hostProfileOwnedDirs,
  hostGitPaths,
  hostLedgerMarkerFile,
  hostStateDbFile,
  type HostProfileLayout,
  type DesktopRootsInput,
} from "./profile";

export interface OpenHostProfile {
  bootId: string;
  layout: HostProfileLayout;
  db: Database.Database;
  /** Receipts and workspace bindings; interrupted receipts already recovered. */
  hostDb: Database.Database;
  /** The desktop's roots, captured before the profile replaced the environment. */
  desktopRoots: readonly string[];
  /** Throws once the folder at the profile's path is no longer the one this process owns. */
  verify(): void;
  /** Closes both databases, then restores the environment and gives up the
   * profile. A failed close throws and keeps the profile owned. */
  release(): void;
}

/** The folder at a profile's path is not the one its caller made (see `expectRoot`). */
export class HostProfileReplacedError extends Error {
  constructor(root: string) {
    super(`${root} is not the folder made for this profile; nothing in it was opened.`);
  }
}

function assertExpectedRoot(root: string, expected: { dev: bigint; ino: bigint } | undefined): void {
  if (!expected) return;
  const found = lstatSync(root, { bigint: true });
  if (!found.isDirectory() || found.dev !== expected.dev || found.ino !== expected.ino) throw new HostProfileReplacedError(root);
}

export type OpenHostProfileDeps = {
  env?: NodeJS.ProcessEnv;
  isolation?: Parameters<typeof assertHostProfileIsolated>[1];
  openDb?: typeof openZerosDb;
  closeDb?: () => void;
  desktop?: DesktopRootsInput;
  closeHostDb?: (db: Database.Database) => void;
  openHostDb?: typeof openHostStateDb;
  writeMarker?: typeof writeLedgerMarker;
  /**
   * The folder the caller made for this profile (its device and inode): a
   * folder found at the path instead is refused once the lock is held, before
   * any file, folder or database in it is created or opened.
   */
  expectRoot?: { dev: bigint; ino: bigint };
  installation?: Installation | null;
  /** Only waitForUpdate names the unfinished update it opens the profile for. Everyone else is refused during one. */
  duringUpdate?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The ledger id the profile's marker records, or null with no marker. A
 * marker that cannot be read or names no ledger refuses startup. */
function readLedgerMarker(file: string): string | null {
  if (!existsSync(file)) return null;
  let ledgerId: unknown;
  try {
    ledgerId = (JSON.parse(readFileSync(file, "utf8")) as { ledgerId?: unknown }).ledgerId;
  } catch {
    ledgerId = undefined;
  }
  if (typeof ledgerId !== "string" || !UUID.test(ledgerId))
    throw new HostLedgerMismatchError(file, `The host profile's ledger marker at ${file} names no ledger this engine can verify.`);
  return ledgerId;
}

/** Published with rename after an fsync, so a crash leaves either no marker
 * (the next start finishes initializing) or a complete one. */
function writeLedgerMarker(file: string, bootId: string, ledgerId: string): void {
  const temporary = `${file}.${bootId}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify({ version: 1, ledgerId, initializedBy: bootId, initializedAt: Date.now() }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (process.platform === "win32") return publishWindowsLedger(temporary, file);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  const dir = openSync(path.dirname(file), "r");
  try {
    fsyncSync(dir);
  } finally {
    closeSync(dir);
  }
}

/** Every root the engine will actually use must be the profile's own. */
function assertEffectiveRoots(layout: HostProfileLayout): void {
  const expected: Array<[string, string | null]> = [
    [layout.dataDir, zerosDataDir()],
    [layout.stateRoot, zerosStateRoot()],
    [layout.workspacesRoot, zerosWorkspacesRoot()],
    [layout.designWorkspacesRoot, zerosDesignWorkspacesRoot()],
    [layout.logDir, zerosLocalLogDir()],
    [path.join(layout.dataDir, "zeros.db"), zerosDbFile()],
  ];
  for (const [want, actual] of expected)
    if (actual !== want) throw new HostProfileError(`The host profile's root ${want} is overridden in this process (${actual ?? "none"}).`);
}

/**
 * Ownership comes before the profile's roots are applied or its database is
 * opened, so a second launch never touches, migrates or backs up a profile
 * another host owns. Paths under the root are checked before the lock is
 * created and again before the database opens; desktop roots are captured
 * before the environment changes. A required backup that fails, or a schema
 * this engine cannot identify, stops startup unmigrated.
 */
export function openHostProfile({ root }: { root: string }, deps: OpenHostProfileDeps = {}): OpenHostProfile {
  if (process.platform === "win32" && !localWindowsPath(root)) throw new HostProfileError("A Windows host needs a local folder.");
  // Windows never creates a root: only `zeros host init` gives it a private access list.
  if (process.platform === "win32" && !existsSync(root))
    throw new HostProfileError(`The host profile path ${root} does not exist. Make it with zeros host init --profile <new-absolute-folder> first.`);
  const layout = hostProfileLayout(canonicalHostPath(hostProfileLayout(root).root));
  if (process.platform === "win32" && (realpathSync(root) !== root || !localWindowsPath(layout.root))) throw new HostProfileError("Use the physical Windows profile path.");
  const env = deps.env ?? process.env;
  assertHostProfileIsolated(layout, deps.isolation);
  const desktopRoots = Object.freeze(captureDesktopRoots(env, deps.desktop));
  assertNoDesktopOverlap(layout, desktopRoots);
  assertHostProfilePathsSafe(layout);
  const update = openUpdate(layout.root, deps.installation);
  if (update && update.id !== deps.duringUpdate) throw duringUpdate(update.installation);
  const { copies: copiesBeforeUpdate } = update ?? {};
  // Before the lock too: a folder put in place of the caller's never gets a lock file written into it.
  assertExpectedRoot(layout.root, deps.expectRoot);
  const ownership = acquireHostProfileLock(layout);
  const hostDbFile = hostStateDbFile(layout);
  const previous = Object.keys(hostProfileEnv(layout)).map(name => [name, env[name]] as const);
  const previousGit = hostGitEnvironment();
  const restoreEnv = () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    setHostGitEnvironment(previousGit);
  };
  let ownedUntilExit = false;
  let writer: ProfileOwnership | undefined;
  try {
    assertExpectedRoot(layout.root, deps.expectRoot);
    // Before data/ is created or zeros.db opens: a profile that lost its
    // ledger must not be partly recreated on the way to refusing.
    const marker = hostLedgerMarkerFile(layout);
    const ledgerId = readLedgerMarker(marker);
    if (ledgerId !== null && !existsSync(hostDbFile)) throw new HostLedgerMissingError(hostDbFile);
    for (const dir of [layout.root, ...hostProfileOwnedDirs(layout)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const git = hostGitPaths(layout);
    // Exclusive create, so no check-then-open window: an existing file is kept as is.
    try {
      closeSync(openSync(git.globalConfig, "wx", 0o600));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    assertHostProfilePathsSafe(layout);
    if (isZerosDbOpen()) throw new Error("A database is already open in this process; a host profile needs its own process.");
    writer = claimProfile(layout.dataDir, "host");
    applyHostProfile(layout, env);
    setHostGitEnvironment({ ...git, workspacesRoot: canonicalHostPath(layout.workspacesRoot) });
    if (!deps.openDb) assertEffectiveRoots(layout);
    if (!deps.openHostDb && existsSync(hostDbFile)) preflightHostLedger(hostDbFile, ledgerId ?? undefined);
    const db = (deps.openDb ?? openZerosDb)({ requireMigrationBackup: true, copiesBeforeUpdate });
    const closeDb = deps.closeDb ?? closeZerosDbStrict;
    const closeHostDb = deps.closeHostDb ?? ((handle: Database.Database) => handle.close());
    let hostDb: Database.Database;
    try {
      hostDb = (deps.openHostDb ?? openHostStateDb)(hostDbFile, { bootId: ownership.bootId, copiesBeforeUpdate, ...(ledgerId === null ? {} : { ledgerId }) });
      if (ledgerId === null) {
        try {
          const id = readHostLedgerId(hostDb);
          if (id === null) throw new HostLedgerMismatchError(hostDbFile);
          (deps.writeMarker ?? writeLedgerMarker)(marker, ownership.bootId, id);
        } catch (error) {
          try {
            closeHostDb(hostDb);
          } catch (closeError) {
            throw new DatabaseCloseUncertainError(error, closeError);
          }
          throw error;
        }
      }
    } catch (error) {
      if (error instanceof DatabaseCloseUncertainError) ownedUntilExit = true;
      try {
        closeDb();
      } catch (closeError) {
        // The writer may still be open: keep the profile owned by this process.
        ownedUntilExit = true;
        throw closeError;
      }
      throw error;
    }
    let hostDbOpen = true;
    let released = false;
    const verify = writer.verify;
    return {
      bootId: ownership.bootId,
      layout,
      db,
      hostDb,
      desktopRoots,
      verify,
      release() {
        if (released) return;
        // Closing deletes SQLite's log by its path, which can now be another volume's.
        verify();
        if (hostDbOpen) {
          closeHostDb(hostDb);
          hostDbOpen = false;
        }
        closeDb();
        released = true;
        restoreEnv();
        writer?.release();
        ownership.release();
      },
    };
  } catch (error) {
    // The writer may still be open: keep the profile owned and its roots
    // applied until this process exits.
    if (ownedUntilExit || error instanceof DatabaseCloseUncertainError) throw error;
    restoreEnv();
    writer?.release();
    ownership.release();
    throw error;
  }
}
