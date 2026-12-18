import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  assertWindowsStorage, createPrivateWindowsProfile, localWindowsPath, publishWindowsLedger,
} from "../../src/engine/host/windows-profile";

const unsafe = () => new Error("host-launch-keys-unavailable");

/** Keep sealed launch records in an owner-only directory on local NTFS.
 * The service does not rely on Unix mode bits or on a controller profile. */
export function windowsLaunchFile(parent: string, id: string, create: boolean) {
  if (process.platform !== "win32" || !localWindowsPath(parent) || !/^[a-f0-9]{64}$/.test(id)) throw unsafe();
  const root = join(parent, "remote-host-keys");
  if (create && !lstatSync(root, { throwIfNoEntry: false })) createPrivateWindowsProfile(root);
  const dir = lstatSync(root, { bigint: true });
  const file = join(root, id + ".launch");
  function check(paths: string[]) {
    assertWindowsStorage(root, paths);
    const current = lstatSync(root, { bigint: true });
    if (!current.isDirectory() || current.ino !== dir.ino || current.dev !== dir.dev) throw unsafe();
  }
  return {
    read() {
      check([]);
      const prior = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!prior) return null;
      if (!prior.isFile() || prior.nlink !== 1n || prior.size > 16384n) throw unsafe();
      check([file]);
      const fd = openSync(file, "r");
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (opened.ino !== prior.ino || opened.dev !== prior.dev || opened.nlink !== 1n ||
            !opened.isFile() || opened.size !== prior.size) throw unsafe();
        return readFileSync(fd, "utf8");
      } finally { closeSync(fd); }
    },
    publish(text: string) {
      if (!create || Buffer.byteLength(text) > 16384) throw unsafe();
      check([]);
      const temp = join(root, randomUUID() + ".tmp");
      const fd = openSync(temp, "wx");
      const owned = fstatSync(fd, { bigint: true });
      const same = () => {
        const current = lstatSync(temp, { bigint: true, throwIfNoEntry: false });
        return current?.ino === owned.ino && current.dev === owned.dev && current.isFile() && current.nlink === 1n;
      };
      try {
        try {
          writeFileSync(fd, text);
          fsyncSync(fd);
        } finally { closeSync(fd); }
        check([temp]);
        if (!same()) throw unsafe();
        publishWindowsLedger(temp, file);
      } catch (error) {
        check([]);
        if (same()) unlinkSync(temp);
        throw error;
      }
    },
  };
}
