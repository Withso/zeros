import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
  DesignDirectoryChange,
  DesignDirectoryChangeReply,
  DesignDirectoryRefusal,
} from "@zeros/design-runtime/directories";
import { portableDesignName } from "@zeros/protocol/design-path";
import type { Workspace } from "../git/types";
import { renameWorkspaceDesignApi } from "./design-api";
import { assertSafeProspectiveDesignDirectory, resolveDesignDirectoryPointerState } from "./directory";
import {
  activeDesignDirectory,
  hiddenDesignDirectories,
  liveDesignDirectories,
  readDesignDirectoryListing,
} from "./directory-listing";
import {
  primeDesignDirectoryName,
  sanitizeDesignDirectoryName,
  withDesignDirectoryNameLease,
} from "./directory-registry";
import { discoverFrameFiles, readCanvas } from "./document-storage";
import { initializeDesignDocumentUnlocked, recoverPendingDesignTransactionUnlocked } from "./document-transactions";
import { assertDesignFilesNotIgnored, DesignFilesIgnoredError, designGitignoreSource } from "./gitignore";
import { opSettingsPreviewWrite, opSettingsResolve, opSettingsWrite } from "./host/settings-ops";
import { editParsedJsonPreservingFormat } from "./json-format-edit";
import {
  DESIGN_MANIFEST_FILE,
  HIDDEN_DESIGN_MANIFEST_FILE,
  parseDesignManifest,
  serializeDesignManifest,
  serializeDesignRegistration,
} from "./manifest";
import {
  assertSafeDesignStoragePath,
  copiedDesignDirectories,
  createDesignDirectoryPages,
  designDirectoryEntry,
  invalidateDesignManifestDiscovery,
  newDesignDirectoryId,
  readDesignDirectoryRegistry,
  readDesignStorageFile,
  readDirectoryDesignLayout,
  recoverWorkspaceDesignMetadata,
} from "./metadata";
import { rememberKnownDesignDirectories } from "./known-directories";
import { atomicWriteDesignStorageFile, syncDesignStorageDirectory } from "./metadata-storage";
import { renamedDesignStyles } from "./page-history";
import { designPagesMigrationGeneration } from "./pages-migration";
import { forgetRecognizedDesignDirectory, rememberRecognizedDesignDirectories } from "./recognition-store";
import { renameDesignRuntimeAudits } from "./runtime-audits";
import { renameDesignSelection } from "./selection";
import { fenceDesignSnapshotReads } from "./snapshot-epoch";
import type { DesignDirectoryRename } from "./workspace-history";
import { assertDesignWriteAuthorized } from "./write-authority";

/** What a change needs from the engine that serves the checkout, on this computer or in a cloud workspace. */
export interface DesignDirectoryChangeHost {
  /** Whether an agent works in this workspace. It would go on writing to the place it knows. */
  designAgentsAtWork(workspaceId: string): boolean;
  /** Keeps the Undo steps this engine holds for the renamed folder. */
  renameDesignHistory(workspacePath: string, rename: DesignDirectoryRename): void;
}

type Outcome = { directory: string } | { refused: DesignDirectoryRefusal };

/** Folders discovery never enters: a Design folder called like one of them would be lost. */
const UNDISCOVERED = new Set(["node_modules"]);
const MAX_NAME_BYTES = 255;

const refuse = (refused: DesignDirectoryRefusal): Outcome => ({ refused });
const onDisk = (root: string, directory: string) => path.join(root, ...directory.split("/"));
const contains = (outer: string, inner: string) =>
  portableDesignName(inner).startsWith(`${portableDesignName(outer)}/`);

function usableDirectoryName(value: string): string | null {
  const directory = sanitizeDesignDirectoryName(value);
  return directory && directory.split("/").every((segment) => !segment.startsWith(".") &&
    !UNDISCOVERED.has(portableDesignName(segment)) && Buffer.byteLength(segment) <= MAX_NAME_BYTES) ? directory : null;
}

function choose(workspace: Workspace, directory: string): void {
  const id = designDirectoryEntry(workspace.path, directory)?.id;
  const patch = { design: id ? { directory_id: id, directory: null } : { directory, directory_id: null } };
  opSettingsPreviewWrite("workspace-local", patch, workspace.path);
  opSettingsWrite("workspace-local", patch, workspace.path);
}

/** Whether this workspace's settings name the folder by its ID, which a rename does not change. */
function chosenById(workspace: Workspace, id: string): boolean {
  const design = opSettingsResolve(workspace.path, workspace.repoRoot).effective.design as
    { directory?: unknown; directory_id?: unknown } | undefined;
  return design?.directory_id === id && design.directory === undefined;
}

/** Git keeps a hidden, renamed or deleted folder until the next commit, so with
 * nothing chosen the next start would find several and pick one of them. */
async function keepChosen(workspace: Workspace, active: string | null): Promise<void> {
  if (!active) return;
  const pointer = await pointerOf(workspace);
  if (!pointer.valid || !pointer.configured || pointer.directory !== active) choose(workspace, active);
}

const pointerOf = (workspace: Workspace) =>
  resolveDesignDirectoryPointerState({ repoRoot: workspace.repoRoot, workspacePath: workspace.path });

/** Finish what an interrupted save left, and bring an older folder to the paged layout, as its next edit would. */
async function settleLayout(root: string, directory: string): Promise<void> {
  await withDesignDirectoryNameLease(root, directory, async () => {
    if (readDirectoryDesignLayout(root, directory)?.kind === "meta-v3") await recoverPendingDesignTransactionUnlocked(root);
    else await initializeDesignDocumentUnlocked(root, { force: true });
  });
}

/** The repository's ignore rules once these are its Design folders, or null when Git would still ignore one of the files. */
function plannedIgnoreRules(
  root: string, directories: readonly string[], files: string[], renamed?: { from: string; to: string },
): { before: string | null; after: string } | null {
  const before = readDesignStorageFile(root, ".gitignore");
  const after = designGitignoreSource(before, [...directories]);
  try {
    assertDesignFilesNotIgnored(root, files, after, renamed);
  } catch (error) {
    if (error instanceof DesignFilesIgnoredError) return null;
    throw error;
  }
  return { before, after };
}

function designFilesOf(directory: string, frames: readonly string[] = []): string[] {
  return [`meta/${DESIGN_MANIFEST_FILE}`, "meta/canvas.json", "tokens.css", "rules.md", ...frames].map((file) => `${directory}/${file}`);
}

/** Steps on disk that are taken back together when one of them fails. */
function runTogether(run: (did: (undo: () => void) => void) => void): void {
  const undo: (() => void)[] = [];
  try {
    run((step) => undo.push(step));
  } catch (error) {
    for (const step of undo.reverse()) step();
    throw error;
  }
}

function writeSource(root: string, file: string, before: string | null, after: string, did: (undo: () => void) => void): void {
  if (before === after) return;
  atomicWriteDesignStorageFile(root, file, after);
  // A file this change created stays: an ignore rule for a folder that kept its name does no harm.
  if (before !== null) did(() => atomicWriteDesignStorageFile(root, file, before));
}

function moveOnDisk(root: string, from: string, to: string, did: (undo: () => void) => void): void {
  assertDesignWriteAuthorized();
  assertSafeDesignStoragePath(root, `${from}/.zeros-validation`);
  const move = (source: string, target: string) => {
    renameSync(onDisk(root, source), onDisk(root, target));
    syncDesignStorageDirectory(path.dirname(onDisk(root, target)));
    invalidateDesignManifestDiscovery(root);
  };
  move(from, to);
  did(() => move(to, from));
}

function writeId(root: string, file: string, id: string, did: (undo: () => void) => void): void {
  const before = readDesignStorageFile(root, file)!;
  const manifest = parseDesignManifest(before)!;
  writeSource(root, file, before,
    manifest.document ? serializeDesignManifest(id, manifest.document) : serializeDesignRegistration(id, manifest.version), did);
}

/** The registration under its other name: hidden, or found again. The folder and its ID stay as they are. */
function moveRegistration(root: string, directory: string, from: string, to: string, did: (undo: () => void) => void): void {
  assertDesignWriteAuthorized();
  const source = assertSafeDesignStoragePath(root, `${directory}/meta/${from}`);
  const target = assertSafeDesignStoragePath(root, `${directory}/meta/${to}`);
  const move = (before: string, after: string) => {
    renameSync(before, after);
    syncDesignStorageDirectory(path.dirname(after));
    invalidateDesignManifestDiscovery(root);
  };
  move(source, target);
  did(() => move(target, source));
}

async function create(workspace: Workspace, requested: string): Promise<Outcome> {
  const root = workspace.path;
  const directory = usableDirectoryName(requested);
  if (!directory) return refuse("name");
  const live = await liveDesignDirectories(root);
  const known = [...live, ...hiddenDesignDirectories(root).keys()];
  if (known.some((folder) => contains(folder, directory))) return refuse("name");
  if (nameTaken(root, directory)) return refuse("taken");
  try {
    await assertSafeProspectiveDesignDirectory(root, directory);
  } catch {
    // Its parent is a link, a file, or spelled differently on disk.
    return refuse("name");
  }
  if (!plannedIgnoreRules(root, [...live, directory], designFilesOf(directory))) return refuse("ignored");
  assertDesignWriteAuthorized();
  const made = mkdirSync(onDisk(root, directory), { recursive: true });
  if (made) syncDesignStorageDirectory(path.dirname(made));
  try {
    await withDesignDirectoryNameLease(root, directory, async () => {
      // Beside other registered folders, an edit only opens one that is registered itself.
      createDesignDirectoryPages(root, directory, { ...await readCanvas(root) });
      await initializeDesignDocumentUnlocked(root, { force: true });
    });
    choose(workspace, directory);
  } catch (error) {
    if (made) rmSync(made, { recursive: true, force: true });
    throw error;
  }
  primeDesignDirectoryName(root, directory);
  await rememberRecognizedDesignDirectories(root, [directory]);
  return { directory };
}

/** Whether something other than `except` is called like this, in any letter case. */
function nameTaken(root: string, directory: string, except?: string): boolean {
  let entries: string[];
  try {
    entries = readdirSync(onDisk(root, path.posix.dirname(directory)));
  } catch (error) {
    // Nothing there yet, or a file where a folder would have to be.
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
    throw error;
  }
  const name = portableDesignName(path.posix.basename(directory));
  return entries.some((entry) => entry !== except && portableDesignName(entry) === name);
}

/** The canvas files that name a stylesheet inside the renamed folder. */
function movedCanvases(root: string, live: readonly string[], from: string, to: string): { file: string; before: string; after: string }[] {
  return live.flatMap((directory) => {
    const file = `${directory}/meta/canvas.json`;
    const before = readDesignStorageFile(root, file);
    if (before === null) return [];
    const canvas = JSON.parse(before) as Record<string, unknown>;
    if (canvas.styles === undefined) return [];
    const next = { ...canvas, styles: renamedDesignStyles(canvas.styles, from, to) };
    if (isDeepStrictEqual(next, canvas)) return [];
    return [{ file: directory === from ? `${to}/meta/canvas.json` : file, before,
      after: editParsedJsonPreservingFormat(before, canvas, next) ?? `${JSON.stringify(next, null, 2)}\n` }];
  });
}

async function rename(workspace: Workspace, from: string, requested: string, host: DesignDirectoryChangeHost): Promise<Outcome> {
  const root = workspace.path;
  const live = await liveDesignDirectories(root);
  if (!live.includes(from)) return refuse("gone");
  const name = usableDirectoryName(requested);
  if (!name || name.includes("/")) return refuse("name");
  const parent = path.posix.dirname(from);
  const to = parent === "." ? name : `${parent}/${name}`;
  if (to === from) return { directory: from };
  if (nameTaken(root, to, path.posix.basename(from))) return refuse("taken");
  if (host.designAgentsAtWork(workspace.id)) return refuse("busy");
  await settleLayout(root, from);
  const frames = await withDesignDirectoryNameLease(root, from, () => discoverFrameFiles(root));
  const folders = live.map((directory) => directory === from ? to : directory);
  const rules = plannedIgnoreRules(root, [...folders, ...hiddenDesignDirectories(root).keys()], designFilesOf(to, frames), { from, to });
  if (!rules) return refuse("ignored");
  const active = activeDesignDirectory(root, await pointerOf(workspace), live);
  // By ID before the folder moves: at every moment in between, the workspace finds the folder it had.
  const { id } = designDirectoryEntry(root, from)!;
  if (active === from && !chosenById(workspace, id)) choose(workspace, from);
  const generation = designPagesMigrationGeneration(root, from);
  const canvases = movedCanvases(root, live, from, to);
  runTogether((did) => {
    writeSource(root, ".gitignore", rules.before, rules.after, did);
    moveOnDisk(root, from, to, did);
    rememberKnownDesignDirectories(root, { [id]: to });
    did(() => rememberKnownDesignDirectories(root, { [id]: from }));
    for (const { file, before, after } of canvases) writeSource(root, file, before, after, did);
    if (designDirectoryEntry(root, to)?.id !== id) throw new Error("The renamed Design folder lost its ID.");
  });
  const renamed = { from, to, generation };
  if (active === from) primeDesignDirectoryName(root, to);
  else await keepChosen(workspace, active);
  renameWorkspaceDesignApi(root, renamed);
  renameDesignRuntimeAudits(root, renamed);
  renameDesignSelection(workspace.id, from, to);
  host.renameDesignHistory(root, renamed);
  await forgetRecognizedDesignDirectory(root, from);
  await rememberRecognizedDesignDirectories(root, [to]);
  return { directory: to };
}

async function hide(workspace: Workspace, directory: string, host: DesignDirectoryChangeHost): Promise<Outcome> {
  const root = workspace.path;
  const live = await liveDesignDirectories(root);
  if (!live.includes(directory)) return refuse("gone");
  const others = live.filter((folder) => folder !== directory);
  if (!others.length) return refuse("last");
  if (host.designAgentsAtWork(workspace.id)) return refuse("busy");
  await settleLayout(root, directory);
  const active = activeDesignDirectory(root, await pointerOf(workspace), live);
  const next = active === directory ? others[0]! : active;
  // The other folder is chosen first, so the workspace never points to one that is hidden.
  await keepChosen(workspace, next);
  if (next) primeDesignDirectoryName(root, next);
  runTogether((did) => moveRegistration(root, directory, DESIGN_MANIFEST_FILE, HIDDEN_DESIGN_MANIFEST_FILE, did));
  await forgetRecognizedDesignDirectory(root, directory);
  return { directory };
}

async function restore(workspace: Workspace, directory: string): Promise<Outcome> {
  const root = workspace.path;
  const live = await liveDesignDirectories(root);
  const hidden = hiddenDesignDirectories(root);
  const saved = hidden.get(directory);
  if (!saved) return refuse("gone");
  if (live.some((folder) => contains(folder, directory) || contains(directory, folder))) return refuse("name");
  const rules = plannedIgnoreRules(root, [...live, ...hidden.keys()], designFilesOf(directory));
  if (!rules) return refuse("ignored");
  const active = activeDesignDirectory(root, await pointerOf(workspace), live);
  const copied = copiedDesignDirectories(root).has(directory);
  // Another folder can have its ID by now.
  const id = Object.hasOwn(readDesignDirectoryRegistry(root)?.directories ?? {}, saved) ? newDesignDirectoryId() : saved;
  runTogether((did) => {
    writeSource(root, ".gitignore", rules.before, rules.after, did);
    if (id !== saved) writeId(root, copied ? readDirectoryDesignLayout(root, directory)!.manifestFile : `${directory}/meta/${HIDDEN_DESIGN_MANIFEST_FILE}`, id, did);
    if (!copied) moveRegistration(root, directory, HIDDEN_DESIGN_MANIFEST_FILE, DESIGN_MANIFEST_FILE, did);
    if (designDirectoryEntry(root, directory)?.id !== id) throw new Error("The restored Design folder lost its ID.");
  });
  await keepChosen(workspace, active);
  await rememberRecognizedDesignDirectories(root, [directory]);
  return { directory };
}

/** Runs alone in the checkout's Git lane and its document lane, outside any
 * directory lease. Nothing is staged or committed. */
export async function changeDesignDirectory(
  workspace: Workspace,
  change: DesignDirectoryChange,
  host: DesignDirectoryChangeHost,
): Promise<DesignDirectoryChangeReply> {
  recoverWorkspaceDesignMetadata(workspace.path);
  let outcome: Outcome;
  try {
    outcome = change.kind === "create" ? await create(workspace, change.directory)
      : change.kind === "rename" ? await rename(workspace, change.directory, change.name, host)
      : change.kind === "hide" ? await hide(workspace, change.directory, host)
      : await restore(workspace, change.directory);
  } finally {
    // A read already on its way belongs to the folders as they were.
    invalidateDesignManifestDiscovery(workspace.path);
    fenceDesignSnapshotReads(workspace.path);
  }
  return { ...outcome, listing: await readDesignDirectoryListing({ path: workspace.path, repoRoot: workspace.repoRoot, workspacePath: workspace.path }) };
}
