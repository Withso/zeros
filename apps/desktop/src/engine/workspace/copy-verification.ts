import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, read, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import { openBoundedFileSync } from "../files/bounded-read-sync";
import { COPY_MANIFEST_LIMITS, readCopyManifest, type CopyManifest } from "./copy-manifest";

const id = z.string().min(1).max(256);
const endpoint = z.strictObject({
  operationId: z.uuid(), placement: z.enum(["local", "remote", "cloud"]),
  accountId: id, owner: z.enum(["personal", "organization"]), ownerId: id, projectId: id, workspaceId: id, machineId: id,
  accessRevision: id, workspaceRevision: id,
  historyDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
  allowCrossOwner: z.boolean(), canArchive: z.boolean(),
  repositories: z.array(z.strictObject({ id, root: z.string().min(1), gitHead: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable() }))
    .min(1).max(64),
});

/** Resolved by the engine on each side. Roots are private and never sent with the manifest. */
export type CopyEndpoint = z.infer<typeof endpoint>;
type Resolve = () => CopyEndpoint | undefined;
const unavailable = () => new Error("Workspace copy cannot be verified.");
const readChunk = promisify(read);

function bind(servingMachineId: string, resolve: Resolve) {
  const parsed = endpoint.safeParse(resolve());
  if (!parsed.success || parsed.data.machineId !== servingMachineId) throw unavailable();
  const scope = parsed.data;
  if (new Set(scope.repositories.map(repo => repo.id)).size !== scope.repositories.length ||
      new Set(scope.repositories.map(repo => repo.root)).size !== scope.repositories.length) throw unavailable();
  const physical = scope.repositories.map(repo => {
    const dir = lstatSync(realpathSync.native(repo.root), { bigint: true });
    if (!dir.isDirectory() || !dir.ino) throw unavailable();
    return `${dir.dev}:${dir.ino}`;
  });
  if (new Set(physical).size !== physical.length) throw unavailable();
  let lost = false;
  const current = () => {
    try { if (!lost && isDeepStrictEqual(scope, resolve())) return true; }
    catch { /* Unavailable authority ends this attachment. */ }
    lost = true;
    return false;
  };
  return { scope, current, physical };
}

type Binding = ReturnType<typeof bind>;

async function inspect(binding: Binding) {
  const { scope, current } = binding;
  const manifests = new Map<string, CopyManifest>();
  let totalBytes = 0;
  let count = 0;
  for (const { id, root, gitHead } of scope.repositories) {
    const manifest = await readCopyManifest(root, current, {
      totalBytes: COPY_MANIFEST_LIMITS.totalBytes - totalBytes, totalFiles: COPY_MANIFEST_LIMITS.totalFiles - count,
    });
    if (manifest.gitHead !== gitHead) throw unavailable();
    manifests.set(id, manifest);
    totalBytes += manifest.totalBytes;
    count += manifest.files.length + manifest.excluded.length;
  }
  if (!current()) throw unavailable();
  return manifests;
}

type Snapshot = Awaited<ReturnType<typeof inspect>>;
function unchanged(before: Snapshot, after: Snapshot) {
  return before.size === after.size && [...before].every(([id, previous]) => previous.sourceRevision === after.get(id)?.sourceRevision);
}

interface CopySource {
  summary: { operationId: string; omissions: number; repositories: { id: string; files: CopyManifest["files"] }[] };
  read(repositoryId: string, relative: string): Promise<Buffer>;
}

// No deserialized receipt, caller-supplied path or cached grant can authorize a read.
const sources = new WeakMap<CopySource, { binding: Binding; snapshot: Snapshot; attempted: boolean }>();

/** One export view on an authorized workspace. Only disclose bytes after checking the complete file. */
export async function openCopySource(servingMachineId: string, resolve: Resolve): Promise<CopySource> {
  const binding = bind(servingMachineId, resolve);
  const snapshot = await inspect(binding);
  const { scope, current } = binding;
  const roots = new Map(scope.repositories.map(repo => [repo.id, repo.root]));
  const byPath = new Map([...snapshot].map(([id, manifest]) => [id, new Map(manifest.files.map(file => [file.path, file]))]));
  let reading = false;
  const view: CopySource = {
    summary: {
      operationId: scope.operationId,
      omissions: [...snapshot.values()].reduce((count, manifest) => count + manifest.excluded.length, 0),
      repositories: [...snapshot].map(([id, manifest]) => ({ id, files: structuredClone(manifest.files) })),
    },
    async read(repositoryId, relative) {
      const file = byPath.get(repositoryId)?.get(relative);
      const root = roots.get(repositoryId);
      if (!file || !root || reading || !current()) throw unavailable();
      reading = true;
      let fd: number | undefined;
      try {
        fd = openBoundedFileSync(join(root, file.path));
        const info = fstatSync(fd);
        if (!info.isFile() || info.nlink !== 1 || info.size !== file.bytes) throw unavailable();
        const bytes = Buffer.alloc(file.bytes);
        const hash = createHash("sha256");
        for (let offset = 0; offset < file.bytes;) {
          const part = await readChunk(fd, bytes, offset, Math.min(65536, file.bytes - offset), offset);
          if (!part.bytesRead || !current()) throw unavailable();
          hash.update(bytes.subarray(offset, offset + part.bytesRead));
          offset += part.bytesRead;
        }
        const after = fstatSync(fd);
        if (after.size !== file.bytes || after.nlink !== 1 || after.ctimeMs !== info.ctimeMs ||
            hash.digest("hex") !== file.sha256 || !current()) throw unavailable();
        return bytes;
      } catch { throw unavailable(); }
      finally {
        reading = false;
        if (fd !== undefined) closeSync(fd);
      }
    },
  };
  sources.set(view, { binding, snapshot, attempted: false });
  return view;
}

interface ArchiveRequest {
  operationId: string;
  workspaceId: string;
  expectedWorkspaceRevision: string;
  expectedAccessRevision: string;
  expectedSources: { id: string; sourceRevision: string }[];
  destinationWorkspaceId: string;
  expectedDestinationRevision: string;
  expectedDestinations: { id: string; sourceRevision: string }[];
}

/** Both lifecycle locks must be held in deterministic order through the
 * revision check and archive. Devices without this capability offer Copy only. */
export interface MoveAuthority {
  withExclusiveAccess(operationId: string, body: () => Promise<void>): Promise<void>;
  archiveIfCurrent(request: ArchiveRequest): Promise<void>;
}

/** Inspect both independently registered checkouts. A Move requires a fresh
 * confirmation and a source lifecycle operation that atomically verifies
 * the supplied revisions and deduplicates operationId before archiving. */
export async function verifyWorkspaceCopy(source: CopySource, servingMachineId: string, destination: Resolve, move?: MoveAuthority) {
  const state = sources.get(source);
  if (!state || !state.binding.current()) throw unavailable();
  const { binding, snapshot } = state;
  const target = bind(servingMachineId, destination);
  const a = binding.scope, b = target.scope;
  if (binding.physical.some(key => target.physical.includes(key)) || a.operationId !== b.operationId || a.accountId !== b.accountId || a.workspaceId === b.workspaceId ||
      ((a.owner !== b.owner || a.ownerId !== b.ownerId) && !(a.allowCrossOwner && b.allowCrossOwner)) || a.historyDigest !== b.historyDigest ||
      a.repositories.length !== b.repositories.length) throw unavailable();
  for (const repo of b.repositories) {
    const original = a.repositories.find(item => item.id === repo.id);
    if (!original || original.gitHead !== repo.gitHead ||
      (a.machineId === b.machineId && a.repositories.some(item => item.root === repo.root))) throw unavailable();
  }
  const copied = await inspect(target);
  for (const [id, manifest] of snapshot) {
    if (!isDeepStrictEqual(manifest.files, copied.get(id)?.files)) throw unavailable();
  }
  if (!unchanged(snapshot, await inspect(binding)) || !target.current()) throw unavailable();
  const archiveAvailable = !!move && a.canArchive && a.historyDigest !== null && !state.attempted &&
    [...snapshot.values(), ...copied.values()].every(manifest => !manifest.staged && !manifest.excluded.length);
  const confirmation = randomUUID();
  return {
    archiveAvailable, confirmation,
    async confirmArchive(token: string) {
      if (!move || !archiveAvailable || confirmation !== token || state.attempted || !binding.current() || !target.current())
        throw unavailable();
      state.attempted = true;
      let dispatched = false;
      await move.withExclusiveAccess(a.operationId, async () => {
        if (dispatched || !unchanged(copied, await inspect(target)) || !unchanged(snapshot, await inspect(binding)) ||
            !target.current() || !binding.current() || dispatched) throw unavailable();
        // A lost acknowledgement requires reconciliation in the lifecycle ledger.
        dispatched = true;
        await move.archiveIfCurrent({ operationId: a.operationId, workspaceId: a.workspaceId,
          expectedWorkspaceRevision: a.workspaceRevision, expectedAccessRevision: a.accessRevision,
          expectedSources: [...snapshot].map(([id, manifest]) => ({ id, sourceRevision: manifest.sourceRevision })),
          destinationWorkspaceId: b.workspaceId, expectedDestinationRevision: b.workspaceRevision,
          expectedDestinations: [...copied].map(([id, manifest]) => ({ id, sourceRevision: manifest.sourceRevision })) });
      });
      if (!dispatched) throw unavailable();
    },
  };
}
