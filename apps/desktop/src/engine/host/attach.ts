import { lstatSync, type Stats } from "node:fs";
import { createConnection, type Socket } from "node:net";
import path from "node:path";
import { HOST_ATTACH_EXIT, HOST_ATTACH_NOT_RUNNING_LINE, HOST_ATTACH_STDERR_PREFIX } from "./attach-contract";
import { assertHostProfilePathsSafe, hostProfileLayout } from "./profile";

/**
 * DEV ONLY: the attach helper, the forced command of a controller's
 * restricted SSH key (`restrict,command="<dev attach entry> --profile <dir>"`).
 * It is not part of the shipped `zeros` launcher.
 *
 * Its whole job is a byte relay between its standard streams and one socket:
 * the profile's `runtime/remote/controller.sock`. The profile comes only from
 * its own arguments, which the forced command fixes; it never reads
 * `SSH_ORIGINAL_COMMAND` or anything else the controller sends, and never
 * parses a frame. Before connecting it checks the profile's paths the way the
 * host does, and that the socket is a private socket of this user with one
 * name in a private, unlinked directory; once connected it checks the same
 * directory and socket are still there.
 */

export interface HostAttachIo {
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: { write(line: string): unknown };
}

export interface HostAttachOptions {
  uid?: number;
  /** How long a half-closed relay waits for the host to close. */
  drainMs?: number;
  /** Tests only: runs once the socket connected, before it is checked again. */
  afterConnect?: () => void | Promise<void>;
}

/** Exactly `--profile <absolute folder>`: anything else is a usage error. */
export function parseHostAttachArgs(argv: readonly string[]): { profile: string } | null {
  if (argv.length !== 2 || argv[0] !== "--profile") return null;
  const profile = argv[1]!;
  if (!profile || !path.isAbsolute(profile)) return null;
  return { profile: path.resolve(profile) };
}

type Located = { dir: string; socketPath: string; dirStat: Stats; socketStat: Stats };

class AttachRefused extends Error {
  constructor(readonly exit: number, message: string) {
    super(message);
  }
}

function lstatOrNull(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AttachRefused(HOST_ATTACH_EXIT.failed, `${target} could not be checked.`);
  }
}

function locate(runtimeDir: string, uid: number | undefined): Located {
  const dir = path.join(runtimeDir, "remote");
  const socketPath = path.join(dir, "controller.sock");
  const mine = (stat: Stats) => uid === undefined || stat.uid === uid;
  const dirStat = lstatOrNull(dir);
  if (!dirStat) throw new AttachRefused(HOST_ATTACH_EXIT.notRunning, HOST_ATTACH_NOT_RUNNING_LINE);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory() || !mine(dirStat) || (dirStat.mode & 0o077) !== 0)
    throw new AttachRefused(HOST_ATTACH_EXIT.failed, "the controller socket's folder is not a private folder of this user.");
  const socketStat = lstatOrNull(socketPath);
  if (!socketStat) throw new AttachRefused(HOST_ATTACH_EXIT.notRunning, HOST_ATTACH_NOT_RUNNING_LINE);
  if (!socketStat.isSocket() || socketStat.nlink !== 1 || !mine(socketStat) || (socketStat.mode & 0o077) !== 0)
    throw new AttachRefused(HOST_ATTACH_EXIT.failed, "the controller socket is not a private socket of this user with one name.");
  return { dir, socketPath, dirStat, socketStat };
}

const same = (a: Stats, b: Stats | null) => b !== null && a.dev === b.dev && a.ino === b.ino;

function connect(socketPath: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => {
      socket.off("error", failed);
      resolve(socket);
    });
    const failed = (error: NodeJS.ErrnoException) => {
      socket.destroy();
      reject(error.code === "ENOENT" || error.code === "ECONNREFUSED"
        ? new AttachRefused(HOST_ATTACH_EXIT.notRunning, HOST_ATTACH_NOT_RUNNING_LINE)
        : new AttachRefused(HOST_ATTACH_EXIT.failed, "the controller socket could not be reached."));
    };
    socket.once("error", failed);
  });
}

/** Relays until the host closes the connection. Resolves to the exit code. */
function relay(socket: Socket, io: HostAttachIo, drainMs: number): Promise<number> {
  return new Promise(resolve => {
    let failed = false;
    let timer: NodeJS.Timeout | undefined;
    socket.on("error", () => {
      failed = true;
    });
    socket.once("close", () => {
      if (timer) clearTimeout(timer);
      io.stdin.unpipe(socket);
      resolve(failed ? HOST_ATTACH_EXIT.failed : HOST_ATTACH_EXIT.ok);
    });
    // The controller hung up its side: pass the half-close on, and give the
    // host a bounded time to finish before the relay ends.
    io.stdin.once("end", () => {
      timer = setTimeout(() => socket.destroy(), drainMs);
      timer.unref?.();
    });
    socket.pipe(io.stdout, { end: false });
    io.stdin.pipe(socket);
  });
}

export async function runHostAttach(argv: readonly string[], io: HostAttachIo, options: HostAttachOptions = {}): Promise<number> {
  const parsed = parseHostAttachArgs(argv);
  if (!parsed) {
    io.stderr.write(`${HOST_ATTACH_STDERR_PREFIX}usage: attach --profile <absolute profile folder>\n`);
    return HOST_ATTACH_EXIT.usage;
  }
  const uid = "uid" in options ? options.uid : process.getuid?.();
  try {
    const layout = hostProfileLayout(parsed.profile);
    try {
      assertHostProfilePathsSafe(layout, { uid });
    } catch {
      throw new AttachRefused(HOST_ATTACH_EXIT.failed, "the profile's folders are not safe to use.");
    }
    const located = locate(layout.runtimeDir, uid);
    const socket = await connect(located.socketPath);
    // The folder and socket connected to are still the ones checked, and still
    // pass every check (owner, mode, one name); otherwise not a byte is relayed.
    try {
      await options.afterConnect?.();
      const again = locate(layout.runtimeDir, uid);
      if (!same(located.dirStat, again.dirStat) || !same(located.socketStat, again.socketStat)) throw new Error("changed");
    } catch {
      socket.destroy();
      throw new AttachRefused(HOST_ATTACH_EXIT.failed, "the controller socket changed while connecting.");
    }
    return await relay(socket, io, options.drainMs ?? 5_000);
  } catch (error) {
    const refused = error instanceof AttachRefused ? error : new AttachRefused(HOST_ATTACH_EXIT.failed, "the profile could not be attached.");
    io.stderr.write(refused.exit === HOST_ATTACH_EXIT.notRunning ? `${HOST_ATTACH_NOT_RUNNING_LINE}\n` : `${HOST_ATTACH_STDERR_PREFIX}${refused.message}\n`);
    return refused.exit;
  }
}
