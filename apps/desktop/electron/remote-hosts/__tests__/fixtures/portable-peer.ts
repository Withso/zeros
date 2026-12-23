import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, vi } from "vitest";
import { generateDeviceKey } from "../../../../src/engine/host/device-keys";
import { createPrivateWindowsProfile } from "../../../../src/engine/host/windows-profile";
import * as identity from "../../controller-identity";

// The Windows guest hosts the real package. Its loopback peer has no Mac keychain or POSIX directory sync.
export function portablePeer(root: string, name = "peer") {
  if (process.platform === "win32") createPrivateWindowsProfile(root);
  else mkdirSync(root, { mode: 0o700 });
  const { accountControllerProfile, changeDirectory, readPrivateFile, writeNewPrivateFile } = identity;
  const signers = new Map<string, ReturnType<typeof generateDeviceKey>["signer"]>();
  vi.spyOn(identity, "accountControllerProfile").mockImplementation((dir, account) => {
    if (dir !== root) return accountControllerProfile(dir, account);
    expect(account).toBe(name);
    return { root, keys: root, hosts: join(root, "hosts.json"), pins: root, sshRuns: root, uncertain: root };
  });
  vi.spyOn(identity, "sealedPairingKeys").mockReturnValue({
    async create(alias) {
      if (signers.has(alias)) throw new Error("Duplicate test pairing");
      const { signer } = generateDeviceKey();
      signers.set(alias, signer);
      return signer;
    },
    async load(alias) {
      const signer = signers.get(alias);
      if (!signer) throw new Error("Missing test pairing");
      return signer;
    },
    forget(alias) { signers.delete(alias); },
  });
  vi.spyOn(identity, "changeDirectory").mockImplementation((dir, change) => {
    return dir === root ? change() : changeDirectory(dir, change);
  });
  vi.spyOn(identity, "readPrivateFile").mockImplementation((file, limit = identity.CONTROLLER_FILE_LIMIT) => {
    if (dirname(file) !== root) return readPrivateFile(file, limit);
    try {
      const bytes = readFileSync(file);
      if (bytes.length > limit) throw new Error("Oversized peer record");
      return bytes.toString("utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  });
  vi.spyOn(identity, "writeNewPrivateFile").mockImplementation((file, text) => {
    if (dirname(file) !== root) return writeNewPrivateFile(file, text);
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  });
}
