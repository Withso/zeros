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
import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";
import { readSshIdentity } from "../../../electron/remote-hosts/ssh-enrollment";
import { isHostFixtureProfile, markHostFixtureProfile } from "./device-key-store";
import { ensureHostIdentity } from "./host-db";
import { assertHostProfileIsolated, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots, hostProfileLayout } from "./profile";
import { HostProfileReplacedError, openHostProfile } from "./start";

const CHECKOUT = path.resolve(__dirname, "../../../../..");
const ATTACH_ENTRY = path.join(CHECKOUT, "apps/desktop/src/engine/host/attach-entry.ts");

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

/** Paths the forced command can hold: no double quote and no control character (see restrictedKeyLine). */
function assertForcedCommandPaths(values: readonly string[]): void {
  for (const value of values)
    if ([...value].some(char => char === '"' || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) throw new Error(`${value} can't be written into an authorized_keys command (a double quote or a control character).`);
}

/**
 * The forced command for one controller key: this checkout's attach helper,
 * this profile, whatever the controller asks to run. OpenSSH reads the
 * option's double-quoted value taking a backslash as an escape only before a
 * double quote, so the value must hold no double quote (nor a control
 * character); each path inside is one POSIX single-quoted word, whose own
 * backslashes OpenSSH passes on unchanged.
 */
export function restrictedKeyLine(
  profile: string, publicKey: { algorithm: string; key: string },
  where: { node?: string; checkout?: string } = {},
): string {
  const node = where.node ?? process.execPath;
  const checkout = where.checkout ?? CHECKOUT;
  const attach = path.join(checkout, path.relative(CHECKOUT, ATTACH_ENTRY));
  assertForcedCommandPaths([profile, node, checkout]);
  const forced = `cd ${quote(checkout)} && exec ${quote(node)} --import tsx ${quote(attach)} --profile ${quote(profile)}`;
  return `restrict,command="${forced}" ${publicKey.algorithm} ${publicKey.key} zeros-remote-driver`;
}

export function runHostFixture(
  argv: readonly string[], io: HostFixtureIo, env: Record<string, string | undefined> = process.env,
  /** Tests only: runs after `init` made the folder, before the profile is opened. */
  afterMade?: () => void,
): number {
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
      // Before anything is made: a profile `enroll` could not serve, or one in a desktop folder, is refused here.
      assertForcedCommandPaths([root, process.execPath, CHECKOUT]);
      const layout = hostProfileLayout(canonicalHostPath(root));
      assertHostProfileIsolated(layout);
      assertNoDesktopOverlap(layout, captureDesktopRoots(env));
      // Made here, exclusively: a folder (or a host profile) that exists or appears first is never taken over.
      try {
        mkdirSync(root, { mode: 0o700 });
      } catch (error) {
        io.err((error as NodeJS.ErrnoException).code === "EEXIST"
          ? `${root} already exists: a fixture host profile is only made in a new folder.`
          : `${root} could not be made.`);
        return 3;
      }
      // Empty, and the same directory before and after the read (Node can't list through a held descriptor). This
      // samples whatever is at the path now; expectRoot then requires that same directory under the profile lock.
      const made = lstatSync(root, { bigint: true });
      const empty = made.isDirectory() && readdirSync(root).length === 0;
      const after = lstatSync(root, { bigint: true });
      if (!empty || !after.isDirectory() || after.dev !== made.dev || after.ino !== made.ino) {
        io.err(`${root} changed while it was being made; it is left as it is.`);
        return 3;
      }
      afterMade?.();
      let opened;
      try {
        // Checked under the profile lock before anything in the folder is created or opened.
        opened = openHostProfile({ root }, { expectRoot: { dev: made.dev, ino: made.ino } });
      } catch (error) {
        if (!(error instanceof HostProfileReplacedError)) throw error;
        io.err(`${root} changed while it was being made; it is left as it is.`);
        return 3;
      }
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
    // The same check the driver's pair makes: one decoded SSH public key record of an accepted type.
    const publicKey = keyFile ? readSshIdentity(keyFile) : null;
    if (!publicKey?.ok) {
      io.err("--key must be the controller's dedicated .pub file.");
      return 2;
    }
    io.out({ type: "authorized-key", line: restrictedKeyLine(root, publicKey.identity) });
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
