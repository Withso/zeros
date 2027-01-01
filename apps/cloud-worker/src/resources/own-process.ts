import type { ChildProcess } from "node:child_process";
import { readdirSync } from "node:fs";
import { hasProcessStats, processStat } from "./process-stat";

/** A process that this program started. It gets a signal only while its number still stands for it: once it has ended, the
 * computer may give the number to anybody. A few microseconds between the look and the signal remain, which nothing can close.
 * Without /proc there is no look. */
export class OwnProcess {
  private readonly looks = hasProcessStats();
  private readonly startTime: string | undefined;
  constructor(readonly pid: number) { this.startTime = processStat(pid)?.startTime; }

  get alive(): boolean { return !this.looks || (!!this.startTime && processStat(this.pid)?.startTime === this.startTime); }
  /** Its number belongs to another process by now. */
  get replaced(): boolean { return this.looks && !this.alive && !!processStat(this.pid); }

  signal(signal: NodeJS.Signals): void {
    if (!this.alive) return;
    try { process.kill(this.pid, signal); } catch { /* It has just ended. */ }
  }
}

/** A child started with `detached`, and everything it starts that stays in its process group.
 *
 * The group has the child's number, and the computer gives that to nobody else while a process of the group lives. So the
 * number stays ours after the child has ended too, as long as one of those it left behind is still the same process. Make one
 * right after the spawn. */
export class OwnGroup {
  private readonly looks = hasProcessStats();
  private readonly head?: OwnProcess;
  /** Once the child has ended: who was in its group then. */
  private left?: OwnProcess[];

  constructor(child: ChildProcess) {
    if (!child.pid) return;
    this.head = new OwnProcess(child.pid);
    if (this.looks) child.once("exit", () => { this.left = this.members(child.pid!); });
  }

  signal(signal: NodeJS.Signals): void {
    if (!this.head || !this.own(this.head)) return;
    try { process.kill(-this.head.pid, signal); } catch { /* It has just ended. */ }
  }

  private own(head: OwnProcess): boolean {
    return this.left ? this.left.some(process => process.alive && processStat(process.pid)?.group === head.pid) : head.alive;
  }

  private members(group: number): OwnProcess[] {
    // Mostly nobody is left, and this says so without a look at every process.
    try { process.kill(-group, 0); } catch { return []; }
    if (processStat(group)) return [];
    return readdirSync("/proc").filter(name => /^\d+$/.test(name) && processStat(Number(name))?.group === group).map(name => new OwnProcess(Number(name)));
  }
}
