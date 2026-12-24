import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { room, type Room } from "./relay-room";

export const ROOM_FILE = "relay-room";

// The saved room is sealed with the profile's unlock key, so only the owner's
// phrase can restart its connection or provision it again.
export function roomCipher(unlock: Buffer, profileId: string) {
  return Buffer.from(hkdfSync("sha256", unlock, "zeros.host.relay-room.v1", profileId, 32));
}

export function readRoom(root: string, key: Buffer, profileId: string): Room | null {
  const file = join(root, ROOM_FILE);
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  let sealed: Buffer;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) throw new Error();
    sealed = readFileSync(fd);
  } finally { closeSync(fd); }
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from("zeros.host.relay-room.v1\0" + profileId));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return room.parse(JSON.parse(Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString()));
}

export function writeRoom(root: string, key: Buffer, profileId: string, value: Room) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("zeros.host.relay-room.v1\0" + profileId));
  const body = Buffer.concat([cipher.update(JSON.stringify(room.parse(value))), cipher.final()]);
  const temp = join(root, "." + ROOM_FILE + "." + randomUUID() + ".tmp");
  const fd = openSync(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, Buffer.concat([iv, cipher.getAuthTag(), body]));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  try { renameSync(temp, join(root, ROOM_FILE)); } catch (error) {
    try { unlinkSync(temp); } catch { /* the rename failed first */ }
    throw error;
  }
}
