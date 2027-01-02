import { setTimeout as pause } from "node:timers/promises";
import { z } from "zod";
import { RemoteMachineReleasedSchema } from "@zeros/protocol/remote-machines";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "../../src/engine/host/private-file";
import { issuerPost } from "../../src/engine/host/issuer-post";
import type { MachineRequest } from "./device-registration";

const ROOT = "/v1/remote-hosts/machines/";
/** Between tries while Relay can't be reached. After the last one, the app's next start goes on. */
const WAITS_MS = [0, 1_000, 3_000, 9_000];
const notes = z.array(z.uuid()).max(100);

/**
 * Removes the signed-in person's own computers from their account. Access has
 * ended once Zeros says so. The computer's Relay room is freed after that from
 * here, since Zeros never talks to Relay, and noted until it is.
 */
export class OwnMachines {
  private readonly freeing = new Map<string, Promise<void>>();
  private left?: Promise<boolean>;

  constructor(private readonly deps: {
    account: string; folder: string; relay: string | undefined;
    /** Never as anyone but `account`: it rejects once they are signed out. */
    request: MachineRequest;
    wait?: (ms: number) => Promise<unknown>;
  }) {}

  /** False: it may still have access. */
  async remove(machineId: string): Promise<boolean> {
    for (const ms of WAITS_MS.slice(0, 2)) {
      if (ms) await this.wait(ms);
      const removal = await this.release(machineId).catch(() => undefined);
      if (removal === undefined) continue;
      if (removal) {
        this.write([...this.read().filter(id => id !== machineId), machineId]);
        void this.free(machineId, removal);
      }
      return true;
    }
    return false;
  }

  /** This computer itself still has to leave the account. */
  get leaving(): boolean { return this.read(this.leavingFile).length > 0; }

  /** Written down before anything ends here: it outlives the app and a Zeros that can't be reached. It throws when that fails. */
  leaves(machineId: string): void {
    this.save(this.leavingFile, [...this.read(this.leavingFile).filter(id => id !== machineId), machineId]);
  }

  /**
   * True once Zeros has said that this computer is gone, or that it doesn't know it, and that isn't written down any more.
   * A request without an answer may still arrive there, and a note goes on at the next start: each would end whatever has
   * the same number by then.
   */
  leave(): Promise<boolean> {
    return this.left ??= this.tryLeave().finally(() => { this.left = undefined; });
  }

  private async tryLeave() {
    for (const id of this.read(this.leavingFile)) {
      if (!await this.remove(id)) return false;
      try { this.save(this.leavingFile, this.read(this.leavingFile).filter(other => other !== id)); } catch { /* It stays written down. */ }
    }
    return !this.leaving;
  }

  /** Goes on with rooms an earlier run could not free. */
  resume(): void {
    for (const id of this.read()) void this.free(id);
  }

  /** Once no room of a removed computer is being freed. */
  async settled(): Promise<void> { await Promise.all(this.freeing.values()); }

  private wait(ms: number) { return (this.deps.wait ?? pause)(ms); }

  /** The room's signed removal, null when nothing is left to free, undefined without an answer. */
  private async release(machineId: string) {
    const { request } = this.deps, reply = await request("POST", `${ROOT}${machineId}/release`, {});
    if (reply.status === 200) return RemoteMachineReleasedSchema.parse(reply.data).removal;
    if (reply.status !== 404) return undefined;
    if (reply.code) return null;
    // An older Zeros keeps no rooms.
    const { status, code } = await request("DELETE", ROOT + machineId);
    return status === 204 || status === 404 && code ? null : undefined;
  }

  private free(machineId: string, first?: { body: string; proof: string }): Promise<void> {
    const running = this.freeing.get(machineId);
    if (running) return running;
    const done = this.tryFree(machineId, first).catch(() => undefined).finally(() => this.freeing.delete(machineId));
    this.freeing.set(machineId, done);
    return done;
  }

  private async tryFree(machineId: string, first?: { body: string; proof: string }) {
    const { relay, request } = this.deps;
    if (!relay) return;
    for (const ms of WAITS_MS) {
      if (ms) await this.wait(ms);
      const removal = ms || !first ? await this.release(machineId).catch(() => undefined) : first;
      if (removal === undefined) continue;
      if (removal) {
        const reply = await issuerPost(relay, "/issuer/remove", removal).catch(() => undefined);
        await reply?.body?.cancel().catch(() => undefined);
        // 409: that slot is no longer the room's, so it never can be removed with it.
        if (!reply || ![204, 404, 409].includes(reply.status)) continue;
        await request("POST", `${ROOT}${machineId}/release`, { freed: true }).catch(() => undefined);
      }
      return this.write(this.read().filter(id => id !== machineId));
    }
  }

  private get file() { return `removed-computers-${this.deps.account}.json`; }
  private get leavingFile() { return `leaving-computers-${this.deps.account}.json`; }

  private read(file = this.file): string[] {
    try {
      const text = readPrivateFile(this.deps.folder, file, 16 * 1024);
      return text ? notes.parse(JSON.parse(text)) : [];
    } catch { return []; }
  }

  private write(ids: string[]) {
    try { this.save(this.file, ids); } catch { /* A room nobody uses goes by itself after 30 days. */ }
  }

  private save(file: string, ids: string[]) {
    if (ids.length) writePrivateFile(this.deps.folder, file, JSON.stringify(ids.slice(-100)), { exclusive: false });
    else removePrivateFile(this.deps.folder, file);
  }
}
