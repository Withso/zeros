import { createHash } from "node:crypto";
import { openArchive, openList, sealArchive } from "./archive.js";
import { captureBefore } from "./capture.js";
import { withinBudget, type Budget } from "./deadline.js";
import type { SmallBackup, Source } from "./format.js";
import { check } from "./git.js";
import { bestPrior, expiresAfterUse, hasGaps, type Saves } from "./retention.js";
import type { Access, BackupService, Stop } from "./storage.js";

const RECOVERY_LIMIT = 60_000, COMPARISON_LIMIT = 1_000;

type Session = ReturnType<BackupService>;
type Options = {
  access: Access; stop: Stop; sources: Source[]; projectRoot?: string; wake?: AbortSignal;
  enabled?: boolean; supported?: boolean;
};

// Machine side. Only this side sees either manifest or compares file names.
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

function download(session: Session, object: string, part: "list"): ReturnType<typeof openList>;
function download(session: Session, object: string, part: "full"): Promise<SmallBackup>;
async function download(session: Session, object: string, part: "list" | "full") {
  const grant = await session.load(object, part === "list");
  const bytes = await grant.get();
  check(bytes.length === grant.size && (part === "list" || digest(bytes) === grant.digest));
  const decode = part === "list" ? openList : openArchive;
  const key = await grant.unlock();
  try { return await decode(bytes, grant.address, key); }
  finally { key.fill(0); }
}

type Recovery = Saves & { olderUnavailable: boolean };

export async function readSmallBackup(service: BackupService, access: Access): Promise<Recovery> {
  return withinBudget(undefined, async budget => {
    const session = service(access, budget);
    const snapshot = await session.snapshot();
    check(snapshot.latest);
    async function recover(object: string) {
      // Reserve a second attempt even for a transport that never answers.
      // Both objects share the same overall deadline and final access check.
      const attempt = (ms: number) => withinBudget(budget.signal, read =>
        download(service(access, read), object, "full"), ms);
      try { return await attempt(RECOVERY_LIMIT / 2); }
      catch {
        await session.recheck(snapshot);
        return attempt(Math.max(0, Math.floor(budget.end - performance.now() - 100)));
      }
    }
    const [latest, older] = await Promise.all([
      recover(snapshot.latest),
      snapshot.older ? recover(snapshot.older).catch(() => undefined) : undefined,
    ]);
    const saves: Recovery = { latest, ...(older && { older }), olderUnavailable: !!snapshot.older && !older,
      expiresAt: expiresAfterUse(snapshot.lastUse) };
    // Revocation, expiry or replacement must still reject the entire read.
    await session.finish(snapshot);
    return saves;
  }, RECOVERY_LIMIT);
}

export async function writeSmallBackup(service: BackupService, options: Options) {
  if (!options.enabled || !options.supported) return "skipped";
  return withinBudget(options.wake, budget => writeOnMachine(
    read => service(options.access, read, options.stop), options, budget));
}

export async function writeOnMachine(connect: (read: Budget) => Session, options: Pick<Options, "sources" | "projectRoot">,
  budget: Budget, measured?: (omitted: number) => void) {
  const session = connect(budget);
  const snapshot = await session.snapshot();
  const save = await captureBefore(options.sources, options.projectRoot, budget);
  measured?.(save.omitted.length);
  const compareUntil = performance.now() + COMPARISON_LIMIT;
  async function compare(object: string) {
    const remaining = Math.ceil(compareUntil - performance.now());
    if (remaining <= 0) return undefined;
    try {
      return await withinBudget(budget.signal, read =>
        download(connect(read), object, "list"), remaining);
    } catch {
      // A missing object or retired key must not poison later stops.
      // The time limit, access and stop claim still apply to this write.
      await session.recheck(snapshot);
      return undefined;
    }
  }
  let keep: string | undefined;
  if (snapshot.latest) {
    const latest = await compare(snapshot.latest);
    if (latest?.fingerprint === save.fingerprint) {
      await session.finish(snapshot);
      return "unchanged";
    }
    if (hasGaps(save)) {
      const older = snapshot.older ? await compare(snapshot.older) : undefined;
      const selected = bestPrior(save, latest, older);
      if (selected) keep = selected === latest ? snapshot.latest : snapshot.older;
      else if (!latest) keep = snapshot.latest;
    }
  }
  const ticket = await session.begin(snapshot);
  try {
    const bytes = sealArchive(save, ticket.address, ticket.key);
    // Verify the exact representation before the service confirms the
    // stored ciphertext. A writer/reader mismatch cannot displace a save.
    check((await openArchive(bytes, ticket.address, ticket.key)).fingerprint === save.fingerprint);
    const upload = ticket.prepare({ size: bytes.length, listBytes: bytes.readUInt32BE(), digest: digest(bytes) }, keep);
    await upload.put(bytes);
    await upload.confirm();
  } finally { ticket.key.fill(0); }
  return "saved";
}
