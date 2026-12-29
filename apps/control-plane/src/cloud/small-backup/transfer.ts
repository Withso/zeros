import { openArchive, sealArchive } from "./archive.js";
import { captureBefore } from "./capture.js";
import { withinBudget } from "./deadline.js";
import type { SmallBackup, Source } from "./format.js";
import { check } from "./git.js";
import { expiresAfterUse, remember, type Saves } from "./retention.js";
import type { Access, BackupService, Stop } from "./storage.js";

type Session = ReturnType<BackupService>;
type Options = {
  access: Access; stop: Stop; sources: Source[]; projectRoot?: string; wake?: AbortSignal;
  enabled?: boolean; supported?: boolean;
};

// Machine side. Only this side sees either manifest or compares file names.
async function download(session: Session, object: string): Promise<SmallBackup> {
  const { address, bytes, key } = await session.load(object);
  try { return await openArchive(bytes, address, key); }
  finally { key.fill(0); }
}

type Recovery = Saves & { olderUnavailable: boolean };

export async function readSmallBackup(service: BackupService, access: Access): Promise<Recovery> {
  return withinBudget(undefined, async budget => {
    const session = service(access, budget);
    const snapshot = await session.snapshot();
    check(snapshot.latest);
    const saves: Recovery = { olderUnavailable: false, latest: await download(session, snapshot.latest), expiresAt: expiresAfterUse(snapshot.lastUse) };
    if (snapshot.older) {
      try { saves.older = await download(session, snapshot.older); }
      catch { saves.olderUnavailable = true; }
    }
    // Revocation, expiry or replacement must still reject the entire read.
    await session.finish(snapshot);
    return saves;
  });
}

export async function writeSmallBackup(service: BackupService, options: Options) {
  if (!options.enabled || !options.supported) return "skipped";
  return withinBudget(options.wake, async budget => {
    const session = service(options.access, budget, options.stop);
    const snapshot = await session.snapshot();
    const save = await captureBefore(options.sources, options.projectRoot, budget);
    let keep: string | undefined;
    if (snapshot.latest) {
      const latest = await download(session, snapshot.latest);
      if (latest.fingerprint === save.fingerprint) {
        await session.finish(snapshot);
        return "unchanged";
      }
      if (save.omitted.length) {
        const prior: Saves = { latest, expiresAt: expiresAfterUse(snapshot.lastUse) };
        if (snapshot.older) prior.older = await download(session, snapshot.older);
        const { older } = remember(prior, save, snapshot.lastUse);
        if (older) keep = older === latest ? snapshot.latest : snapshot.older;
      }
    }
    const ticket = await session.begin(snapshot);
    try {
      const bytes = sealArchive(save.packed, ticket.address, ticket.key);
      // Verify the exact representation before the service confirms the
      // stored ciphertext. A writer/reader mismatch cannot displace a save.
      check((await openArchive(bytes, ticket.address, ticket.key)).fingerprint === save.fingerprint);
      await ticket.upload(bytes, keep);
    } finally { ticket.key.fill(0); }
    return "saved";
  });
}
