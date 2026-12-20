import { randomUUID } from "node:crypto";
import {
  closeSync, fstatSync, fsyncSync, lstatSync, openSync, readSync, unlinkSync, writeFileSync,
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
      // Reject reparse points before opening, then bind the ACL check to
      // the same open file on both sides of the bounded read.
      try { check([file]); }
      catch (error) {
        if (lstatSync(file, { throwIfNoEntry: false })) throw error;
        check([]);
        return null;
      }
      const fd = openSync(file, "r");
      try {
        const opened = fstatSync(fd, { bigint: true });
        if (!opened.isFile() || opened.nlink !== 1n || opened.size > 16384n) throw unsafe();
        function verify() {
          const named = lstatSync(file, { bigint: true });
          const current = fstatSync(fd, { bigint: true });
          for (const stat of [named, current]) {
            if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== opened.dev || stat.ino !== opened.ino ||
                stat.size !== opened.size || stat.ctimeNs !== opened.ctimeNs || stat.mtimeNs !== opened.mtimeNs) throw unsafe();
          }
        }
        verify();
        const data = Buffer.alloc(Number(opened.size));
        let offset = 0;
        while (offset < data.length) {
          const count = readSync(fd, data, offset, data.length - offset, offset);
          if (!count) throw unsafe();
          offset += count;
        }
        check([file]);
        verify();
        return data.toString("utf8");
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
