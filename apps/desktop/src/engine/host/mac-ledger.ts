import { hkdfSync } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { claimProfile, inspectProfileOwner } from "../profile-owner";
import { hostDeviceSigner, readHostDeviceKey } from "./device-key-store";
import { ensureHostIdentity, openHostStateDb, readHostLedgerId } from "./host-db";
import { readPrivateFile, writePrivateFile } from "./private-file";
import { assertHostProfilePathsSafe, hostProfileLayout, hostStateDbFile } from "./profile";
import { protectedHostKeys } from "./protected-host";
import { readRoom, roomCipher, writeRoom } from "./relay-room-store";
import type { Room } from "./relay-room";

const binding = z.strictObject({ ledgerId: z.uuid(), accountId: z.uuid() });
const refused = () => new Error("This Mac's remote profile is unavailable.");

const heldBy = (root: string) => {
  const record = readPrivateFile(hostProfileLayout(root).runtimeDir, "ledger.json", 1024);
  return record && binding.parse(JSON.parse(record)).accountId;
};
/**
 * Each account has its own pairings here, in its own folder. The first to use
 * remote access on this Mac has `remote`, which is all an older app knows.
 */
export function macProfile(data: string, accountId: string) {
  const first = join(data, "remote"), holder = heldBy(first);
  if (holder === null || holder === accountId) return { root: first, exists: holder !== null };
  const root = join(data, "remote-" + accountId);
  return { root, exists: heldBy(root) === accountId };
}

export function openMacLedger(data: string, accountId: string, profileKey: Buffer) {
  const owner = inspectProfileOwner(data);
  if (owner?.mode !== "service" || owner.pid !== process.pid || !z.uuid().safeParse(accountId).success || profileKey.length !== 32)
    throw refused();
  const layout = hostProfileLayout(macProfile(data, accountId).root);
  for (const path of [layout.root, layout.dataDir, layout.runtimeDir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const dir = lstatSync(path);
    if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) throw refused();
  }
  assertHostProfilePathsSafe(layout);
  const writer = claimProfile(layout.dataDir, "host");
  let db: ReturnType<typeof openHostStateDb> | undefined;
  try {
    const raw = readPrivateFile(layout.runtimeDir, "ledger.json", 1024);
    const prior = raw && binding.parse(JSON.parse(raw));
    const file = hostStateDbFile(layout);
    if (prior && prior.accountId !== accountId) throw refused();
    if (!prior) {
      try { closeSync(openSync(file, "wx", 0o600)); }
      catch (error) {
        // A start that ended before it wrote its record left the ledger here.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    const ledger = lstatSync(file, { throwIfNoEntry: false });
    if (!ledger || (ledger.mode & 0o077)) throw refused();
    const bootId = writer.bootId;
    db = openHostStateDb(file, { bootId, ledgerId: prior ? prior.ledgerId : undefined });
    const identity = ensureHostIdentity(db);
    const ledgerId = readHostLedgerId(db);
    if (!ledgerId) throw refused();
    // Separate the ledger key from the desktop channel. Neither key is
    // handed to the connector or to a paired client.
    const unlock = Buffer.from(hkdfSync("sha256", profileKey, ledgerId, "zeros.mac.host.v1:" + accountId, 32));
    try {
      const keys = protectedHostKeys(db, unlock, readHostDeviceKey(db) ? "resume" : "provision");
      const signer = hostDeviceSigner(db, keys.store);
      if (!prior) writePrivateFile(layout.runtimeDir, "ledger.json", JSON.stringify({ ledgerId, accountId }), { exclusive: true });
      const cipher = roomCipher(unlock, identity.profileId);
      return {
        db, bootId, identity, signer, layout, keys,
        room: () => readRoom(layout.root, cipher, identity.profileId),
        saveRoom: (value: Room) => writeRoom(layout.root, cipher, identity.profileId, value),
        close() {
          cipher.fill(0);
          keys.invitationKey.fill(0);
          try { db?.close(); } finally { writer.release(); }
        },
      };
    } finally { unlock.fill(0); }
  } catch (error) {
    try { db?.close(); } finally { writer.release(); }
    throw error;
  }
}
