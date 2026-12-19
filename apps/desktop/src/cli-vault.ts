import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireHostProfileLock, HostProfileBusyError } from "./engine/host/profile-lock";
import { canonicalHostPath, hostProfileLayout } from "./engine/host/profile";
import { assertWindowsStorage, createPrivateWindowsProfile } from "./engine/host/windows-profile";

const invalid = () => new Error("CLI vault unavailable");
const windows = process.platform === "win32";

/** Another zeros command holds this login's vault for longer than a caller waits. */
export class CliLoginBusyError extends Error {
  constructor() { super("Another zeros command is using this CLI login. Wait for it to finish, then try again."); }
}

export async function hiddenLine(label: string) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw invalid();
  const hidden = new Writable({ write: (_chunk, _encoding, done) => done() });
  const input = createInterface({ input: process.stdin, output: hidden, terminal: true, historySize: 0 });
  const abort = new AbortController();
  input.once("SIGINT", () => abort.abort());
  input.once("close", () => abort.abort());
  try {
    process.stderr.write(label);
    return await input.question("", { signal: abort.signal });
  } finally {
    input.close();
    process.stderr.write("\n");
  }
}

// The CLI runs on headless systems without a keyring. Its unlock phrase
// never goes into a file, child environment, command argument or the agent.
export function accountVault(home: string, lease: string, mirror?: string) {
  if (mirror !== undefined && !/^[a-f0-9]{64}$/.test(mirror)) throw invalid();
  if (!/^zd-(?:[1-9][0-9]?|[a-z0-9]{8})-[0-9a-f]{12}$/.test(lease)) throw invalid();
  const root = join(canonicalHostPath(home), ".zeros-cli-dev");
  if (!lstatSync(root, { throwIfNoEntry: false })) {
    if (windows) createPrivateWindowsProfile(root);
    else mkdirSync(root, { mode: 0o700 });
  }
  const dir = lstatSync(root, { bigint: true });
  const check = () => {
    const live = lstatSync(root, { bigint: true });
    if (!live.isDirectory() || live.ino !== dir.ino || live.dev !== dir.dev || canonicalHostPath(root) !== root) throw invalid();
    if (windows) assertWindowsStorage(root, []);
    else if (live.uid !== BigInt(process.getuid!()) || live.mode & 0o077n) throw invalid();
  };
  check();
  const name = mirror ? lease + ".mirror-" + mirror : lease;
  const file = join(root, name + ".sealed");
  const lock = acquireHostProfileLock({ ...hostProfileLayout(root), lockFile: join(root, name + ".lock") });
  const context = Buffer.from((mirror ? "zeros.cli.mirror.v1/" : "zeros.cli.login.v1/") + name);
  const derive = (phrase: string, salt: Buffer) => {
    if (phrase.length < 12 || phrase.length > 1024) throw invalid();
    return scryptSync(phrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
  };
  return {
    release: lock.release,
    exists: () => !!lstatSync(file, { throwIfNoEntry: false }),
    open(phrase: string): unknown {
      check();
      if (windows) assertWindowsStorage(root, [file]);
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size < 45 || stat.size > 256 * 1024 ||
          (!windows && (stat.uid !== process.getuid!() || stat.mode & 0o077))) throw invalid();
        const bytes = readFileSync(fd);
        const key = derive(phrase, bytes.subarray(0, 16));
        try {
          const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(16, 28));
          decipher.setAAD(context);
          decipher.setAuthTag(bytes.subarray(28, 44));
          return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(44)), decipher.final()]).toString());
        } finally { key.fill(0); }
      } finally { closeSync(fd); }
    },
    save(phrase: string, record: unknown) {
      const salt = randomBytes(16), nonce = randomBytes(12);
      const key = derive(phrase, salt);
      try {
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(context);
        const body = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()]);
        check();
        const temp = join(root, randomUUID() + ".tmp");
        const fd = openSync(temp, "wx", 0o600);
        try {
          try {
            writeFileSync(fd, Buffer.concat([salt, nonce, cipher.getAuthTag(), body]));
            fsyncSync(fd);
          } finally { closeSync(fd); }
          check();
          renameSync(temp, file);
        } catch (error) {
          try { unlinkSync(temp); } catch { /* A failed write stays encrypted. */ }
          throw error;
        }
      } finally { key.fill(0); }
    },
    remove() { check(); unlinkSync(file); },
  };
}

/** The login vault once its lock is free, waiting about five seconds. Another zeros command holds the lock only
 * while it reads, renews or saves the login, never while it prompts. */
export async function openAccountVault(home: string, lease: string, wait: (ms: number) => Promise<unknown> = sleep, attempts = 20) {
  for (let attempt = 1; ; attempt++) {
    try { return accountVault(home, lease); } catch (error) {
      if (!(error instanceof HostProfileBusyError)) throw error;
      if (attempt >= attempts) throw new CliLoginBusyError();
    }
    await wait(250);
  }
}
