import { readdir, readFile, stat } from "node:fs/promises";
import { procReader } from "./watchdog";

const minute = 60_000;
// Linux /proc stat uses USER_HZ (100 on our x86-64 machines), not kernel ticks.
const busyTicks = 3 * 100;
interface Offset { inode: string; position: number }
export interface JobProcess { pid: number; ppid: number; start: string; ticks: number; streams?: (Offset | undefined)[] }
interface Snapshot { rows: JobProcess[]; agents: Map<number, string>; detached?: Set<number> }
interface Observers {
  workspaceId: string;
  terminals(): Map<number, number>;
  turn(chat: string): string | undefined;
  progress(chat: string, delivery: string): void;
  program(): void;
}

async function processStat(pid: number): Promise<JobProcess | undefined> {
  try {
    const line = await readFile(`/proc/${pid}/stat`, "utf8");
    const fields = line.slice(line.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || !fields[19]) return undefined;
    // User and system time, including children already waited for. Summing a
    // whole subtree keeps a compiler's work when it exits between observations.
    const ticks = fields.slice(11, 15).reduce((sum, field) => sum + Number(field), 0);
    return { pid, ppid: Number(fields[1]), start: fields[19], ticks };
  } catch { return undefined; }
}

// A short turn or a terminal can end before the first sample. A process
// reparented to init may retain the worker-owned workspace marker. This
// identifies background work only, never a particular turn.
async function fromWorkspace(pid: number, workspaceId: string): Promise<boolean> {
  try {
    if ((await stat(`/proc/${pid}`)).uid !== process.getuid?.()) return false;
    const data = await readFile(`/proc/${pid}/environ`, "utf8");
    return data.split("\0").includes(`ZEROS_WORKSPACE_ID=${workspaceId}`);
  } catch { return false; }
}

// A background command may redirect stdout or stderr. Read only the kernel's
// offsets, never the output, file names or command line. Pipes have no offset.
async function offset(pid: number, fd: number): Promise<Offset | undefined> {
  try {
    const info = await readFile(`/proc/${pid}/fdinfo/${fd}`, "utf8");
    const inode = /^ino:\s+(\d+)/m.exec(info)?.[1], position = Number(/^pos:\s+(\d+)/m.exec(info)?.[1]);
    return inode && Number.isSafeInteger(position) ? { inode, position } : undefined;
  } catch { return undefined; }
}

async function snapshot(workspaceId: string, previous: Map<number, Sample>): Promise<Snapshot> {
  const pids = (await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(Number);
  const rows = (await Promise.all(pids.map(processStat))).filter((p): p is JobProcess => !!p);
  const detached = new Set<number>();
  const agents = new Map<number, string>(), parents = new Set(rows.map(row => row.ppid)), reader = procReader();
  for (const row of rows) {
    const known = previous.get(row.pid)?.start === row.start;
    if (known) row.streams = await Promise.all([offset(row.pid, 1), offset(row.pid, 2)]);
    if (!known && row.ppid === 1 && row.pid !== process.pid && await fromWorkspace(row.pid, workspaceId)
        && await reader.startTime(row.pid) === row.start) detached.add(row.pid);
    if (row.ppid !== process.pid || !parents.has(row.pid)) continue;
    // The same filtered chat marker used by the memory watchdog. Check that
    // this is still the worker child whose start we just observed.
    const chat = (await reader.environ(row.pid))?.ZEROS_SESSION_ID;
    if (chat && await reader.startTime(row.pid) === row.start) agents.set(row.pid, chat);
  }
  return { rows, agents, detached };
}

interface Sample { start: string; ticks: number; streams?: JobProcess["streams"]; output?: number; chat?: string; delivery?: string }

/** A program can extend the machine's idle deadline. Only the same live turn
 * with an open tool may also use work under its own driver as agent progress. */
export class ProgramActivity {
  private previous = new Map<number, Sample>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  constructor(private readonly observers: Observers, private readonly read = snapshot) {}

  start(): void {
    const next = async () => {
      try { await this.sample(); } catch { this.previous.clear(); }
      if (!this.stopped) this.timer = setTimeout(next, minute).unref();
    };
    void next();
  }
  stop(): void { this.stopped = true; clearTimeout(this.timer); this.previous.clear(); }

  async sample(): Promise<void> {
    const { rows, agents, detached } = await this.read(this.observers.workspaceId, this.previous);
    if (this.stopped) return;
    const terminals = this.observers.terminals(), children = new Map<number, JobProcess[]>();
    for (const row of rows) {
      const list = children.get(row.ppid) ?? [];
      list.push(row);
      children.set(row.ppid, list);
    }
    const next = new Map<number, Sample>();
    // Remember each descendant too. A job can survive its shell or driver
    // and be reparented to init. It then qualifies only as a program.
    let reused = false, redirected = false;
    const tree = (row: JobProcess): Sample => {
      const old = this.previous.get(row.pid);
      if (old && old.start !== row.start) reused = true;
      if (row.streams?.some((stream, i) => {
        const last = old?.streams?.[i];
        return stream && last && stream.inode === last.inode && stream.position > last.position;
      })) redirected = true;
      const current = { start: row.start, ticks: row.ticks, streams: row.streams };
      next.set(row.pid, current);
      for (const child of children.get(row.pid) ?? []) {
        if (!next.has(child.pid)) current.ticks += tree(child).ticks;
      }
      return current;
    };
    let program = false;
    for (const row of rows) {
      const old = this.previous.get(row.pid);
      const prior = old?.start === row.start ? old : undefined;
      const output = terminals.get(row.pid);
      const chat = agents.get(row.ppid);
      if (output === undefined && !chat && !(row.ppid === 1 && (prior || detached?.has(row.pid)))) continue;
      reused = redirected = false;
      const current = tree(row);
      current.output = output;
      current.chat = chat;
      const delivery = chat ? this.observers.turn(chat) : undefined;
      // A later turn in the same chat cannot inherit a background job.
      current.delivery = prior ? prior.delivery : delivery;
      if (!prior || reused) continue;
      const printed = output !== undefined && prior.output !== undefined && output > prior.output;
      if (!printed && !redirected && current.ticks - prior.ticks < busyTicks) continue;
      if (chat && chat === prior.chat && delivery && delivery === prior.delivery) this.observers.progress(chat, delivery);
      else program = true;
    }
    this.previous = next;
    if (program) this.observers.program();
  }
}
