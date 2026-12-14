// DEV ONLY: makes a disposable fixture host profile for the gate 2 two-Mac
// proof, and prints the restricted SSH key line that serves it. Run through
// tsx from a source checkout on the host Mac:
//
//   ZEROS_REMOTE_DRIVER=1 node --import tsx apps/desktop/src/engine/host/fixture-entry.ts init --profile <dir>
//   ZEROS_REMOTE_DRIVER=1 node --import tsx apps/desktop/src/engine/host/fixture-entry.ts enroll --profile <dir> --key <controller.pub>
//
// A fixture profile keeps its device key in a plaintext file, which is why
// only source builds serve one and only for this disposable proof. `enroll`
// prints the line and writes nothing: the owner adds it to authorized_keys.
// Not part of the shipped `zeros` launcher, and no build bundles it.
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { isHostFixtureProfile, markHostFixtureProfile } from "./device-key-store";
import { ensureHostIdentity } from "./host-db";
import { hostProfileLayout } from "./profile";
import { openHostProfile } from "./start";

const CHECKOUT = path.resolve(__dirname, "../../../../..");
const ATTACH_ENTRY = path.join(CHECKOUT, "apps/desktop/src/engine/host/attach-entry.ts");
const KEY_LINE = /^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521) ([A-Za-z0-9+/]+={0,3})(?: [^\n]*)?$/;

export interface HostFixtureIo {
  out(value: Record<string, unknown>): void;
  err(line: string): void;
}

const USAGE = `Usage (development only; ZEROS_REMOTE_DRIVER=1):
  fixture-entry init --profile <new dir>
  fixture-entry enroll --profile <dir> --key <controller key.pub>`;

/** POSIX single quotes: the path is one word whatever it holds. */
const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

function flag(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? undefined : args[at + 1];
}

function readPublicKey(file: string): { algorithm: string; key: string } | null {
  if (!path.isAbsolute(file) || !file.endsWith(".pub")) return null;
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > 16 * 1024) return null;
    const bytes = Buffer.alloc(stat.size);
    for (let offset = 0; offset < bytes.length;) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    const lines = bytes.toString("utf8").split("\n").map(line => line.trim()).filter(line => line !== "" && !line.startsWith("#"));
    const match = lines.length === 1 ? KEY_LINE.exec(lines[0]!) : null;
    return match ? { algorithm: match[1]!, key: match[2]! } : null;
  } finally {
    closeSync(fd);
  }
}

/** The forced command for one controller key: this checkout's attach helper, this profile, whatever the controller asks to run. */
export function restrictedKeyLine(profile: string, publicKey: { algorithm: string; key: string }, node = process.execPath): string {
  const forced = `cd ${quote(CHECKOUT)} && exec ${quote(node)} --import tsx ${quote(ATTACH_ENTRY)} --profile ${quote(profile)}`;
  return `restrict,command=${JSON.stringify(forced)} ${publicKey.algorithm} ${publicKey.key} zeros-remote-driver`;
}

export function runHostFixture(argv: readonly string[], io: HostFixtureIo, env: Record<string, string | undefined> = process.env): number {
  const [command, ...args] = argv;
  if (env.ZEROS_REMOTE_DRIVER !== "1") {
    io.err("The host fixture helper is for development only: set ZEROS_REMOTE_DRIVER=1.");
    return 3;
  }
  const given = flag(args, "profile");
  if (!given || !path.isAbsolute(given) || (command !== "init" && command !== "enroll")) {
    io.err(USAGE);
    return 2;
  }
  const root = path.resolve(given);
  try {
    if (command === "init") {
      if (existsSync(root)) {
        io.err(`${root} already exists: a fixture host profile is only made in a new folder.`);
        return 3;
      }
      const opened = openHostProfile({ root });
      try {
        const identity = ensureHostIdentity(opened.hostDb);
        markHostFixtureProfile(opened.layout.stateRoot);
        io.out({ type: "host-fixture", profile: opened.layout.root, hostId: identity.hostId });
      } finally {
        opened.release();
      }
      return 0;
    }
    if (!isHostFixtureProfile(hostProfileLayout(root).stateRoot)) {
      io.err(`${root} is not a fixture host profile: run init first.`);
      return 3;
    }
    const keyFile = flag(args, "key");
    const publicKey = keyFile ? readPublicKey(keyFile) : null;
    if (!publicKey) {
      io.err("--key must be the controller's dedicated .pub file.");
      return 2;
    }
    io.out({ type: "authorized-key", line: restrictedKeyLine(root, publicKey) });
    return 0;
  } catch (error) {
    io.err((error as Error).message);
    return 1;
  }
}

if (require.main === module) {
  const code = runHostFixture(process.argv.slice(2), {
    out: value => process.stdout.write(`${JSON.stringify(value)}\n`),
    err: line => process.stderr.write(`${line}\n`),
  });
  process.exitCode = code;
}
