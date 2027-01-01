import { join } from "node:path";
import { LocalOrchestrationError } from "@zeros/protocol/local-orchestration";
import { DriveError } from "@zeros/protocol/drive/names";
import { projectForRoot } from "../db/projects";
import { readMark, relativeDrive } from "../drive/folder-io";
import { driveFolders, type DriveFolders } from "../drive/folders";
import { MacDrives } from "../drive/mac";
import { DrivePipe } from "../drive/pipe";

/**
 * Stands in for the lines that will later connect a Mac's shared Drives with
 * DriveRuntime and DriveFolders. The engine has none of them, so nothing there
 * can reach MacDrives. Delete this file once the engine has its own lines, and
 * run these tests through DriveRuntime.
 */
export class ConnectedDrives {
  mac?: MacDrives;
  private tail = Promise.resolve();
  private stopFolders?: () => Promise<void>;
  private generation = 0;
  constructor(private write: (line: string) => void) {}
  accept(value: unknown) {
    const type = (value as { type?: unknown }).type;
    if (type === "host.drive.reset") this.detach();
    else if (type === "host.drive.reply") this.mac?.pipe.receive(value);
  }
  configure(account?: string) {
    if (this.mac?.pipe.account !== account || !account) this.detach();
    const generation = this.generation;
    this.tail = this.tail.then(() => {
      const folders = driveFolders()!;
      if (!this.stopFolders) {
        this.stopFolders = folders.start();
        connect(folders, () => this.mac);
      }
      if (account && !this.mac && generation === this.generation)
        this.mac = new MacDrives(new DrivePipe(account, this.write));
    });
    return this.tail;
  }
  async stop() {
    this.detach();
    await this.tail;
    await this.stopFolders?.();
    this.stopFolders = undefined;
  }
  private detach() {
    this.generation++;
    const draining = this.mac?.stop();
    this.mac = undefined;
    this.tail = Promise.allSettled([this.tail, draining]).then(() => {});
  }
}

function connect(folders: DriveFolders, current: () => MacDrives | undefined) {
  const own = {
    open: folders.open.bind(folders),
    opening: folders.opening.bind(folders),
    begin: folders.begin.bind(folders),
    command: folders.command.bind(folders),
    release: folders.release.bind(folders),
  };
  const owners = new WeakMap<object, MacDrives>();
  const turns = folders["turns"],
    closing = folders["closing"];
  const local = (cwd?: string | null) => {
    const project = cwd && projectForRoot(cwd);
    return project ? { id: "main:" + project.canonicalId, repoRoot: cwd, path: cwd } : undefined;
  };
  type Local = NonNullable<ReturnType<typeof local>>;
  // A signed-out Mac still owns its files. They never become a new Local project.
  const claimed = async (ws: Local) =>
    !folders["places"].has(ws.id) &&
    !!(await readMark(join(ws.path, relativeDrive)).catch(() => undefined))?.id.startsWith("mac:");

  folders.open = async (id, cwd, options = {}) => {
    const ws = local(cwd);
    if (!ws || (await current()?.open(ws, options.end || options.removing)) || (await claimed(ws))) return;
    return own.open(id, cwd, options);
  };
  folders.opening = async (id, cwd) => {
    const ws = local(cwd);
    if (!ws) return;
    const mac = current();
    if (mac && (turns.has(ws.id) ? mac.handles(ws) : await mac.open(ws))) return mac.guide(ws.id);
    if (!(await claimed(ws))) return own.opening(id, cwd);
  };
  folders.begin = async (id, cwd, turn) => {
    const ws = local(cwd);
    if (!ws) return;
    const mac = current();
    await closing.get(ws.id);
    if (!mac || !(await mac.open(ws))) return own.begin(id, cwd, turn);
    await mac.ready(ws.id, AbortSignal.timeout(3000));
    owners.set(turn, mac);
    turns.set(ws.id, (turns.get(ws.id) ?? new Set()).add(turn));
    return async () => {
      owners.delete(turn);
      turns.get(ws.id)?.delete(turn);
      if (!turns.get(ws.id)?.size) turns.delete(ws.id);
      if (mac === current()) await folders.open(ws.id, ws.path, { end: true });
    };
  };
  folders.command = async (root, id, chatId, author, command, args, active, signal, requestId) => {
    const ws = local(root),
      mac = current();
    if (!ws || !mac?.has(ws.id)) return own.command(root, id, chatId, author, command, args, active, signal, requestId);
    const check = () => {
      active();
      if (![...(turns.get(ws.id) ?? [])].some((turn) => turn.chatId === chatId && owners.get(turn) === mac))
        throw new LocalOrchestrationError("NO_CAPABILITY", "The active chat no longer owns this folder.");
    };
    try {
      // Both Drives answer an agent in their own words. Nobody but the agent reads the result.
      return (await mac.command(ws, chatId, author, command, args, check, signal, requestId)) as Awaited<
        ReturnType<typeof own.command>
      >;
    } catch (error) {
      if (error instanceof DriveError) throw new LocalOrchestrationError("UNAVAILABLE", error.message);
      throw error;
    }
  };
  folders.release = async (id) => {
    current()?.release(id);
    await own.release(id);
  };
}
