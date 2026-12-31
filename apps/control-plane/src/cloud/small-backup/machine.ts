import { withinBudget, type Budget } from "./deadline.js";
import type { Source } from "./format.js";
import { check } from "./git.js";
import type { Address } from "./object.js";
import type { Snapshot } from "./storage.js";
import { bringBack, type RestorePlan, type Restored } from "./bring-back.js";
import { readSmallBackup, writeOnMachine } from "./transfer.js";

type ListGrant = { address: Address; size: number; listBytes: number; url: string; key: string };
export type MachineTicket = {
  remainingMs: number;
  plan: { sources: Source[]; projectRoot?: string };
  address: Address; snapshot: Snapshot; url: string; latest: ListGrant | undefined; older: ListGrant | undefined;
  key: string; envelope: { keyVersion: number; ciphertext: string; nonce: string; authTag: string };
};
export type MachineInput = { url: string; id: string };
type WholeGrant = { address: Address; size: number; digest: string; url: string; key: string };
export type RestoreInput = { latest: WholeGrant; older?: WholeGrant; plan: RestorePlan };

// Runs on a machine that was built again, before its worker has a sign-in.
// Everything it may read arrives with the command: two objects at most, each
// with its own key and a short-lived address. The saves are read completely,
// with every byte checked, before anything on this machine changes.
export async function restoreOnMachine({ latest, older, plan }: RestoreInput, signal: AbortSignal, request = fetch): Promise<Restored> {
  const snapshot: Snapshot = { latest: latest.address.object, older: older?.address.object, lastUse: Date.now() };
  const saves = await readSmallBackup((_access, read) => ({
    snapshot: async () => snapshot,
    recheck: async () => { signal.throwIfAborted(); },
    finish: async () => {},
    begin: () => { throw new Error("backup_read_only"); },
    async load(object) {
      const grant = object === snapshot.latest ? latest : older;
      check(grant?.address.object === object);
      return { address: grant.address, digest: grant.digest, size: grant.size, unlock: async () => Buffer.from(grant.key, "base64url"),
        async get() {
          const response = await request(grant.url, { redirect: "error", signal: AbortSignal.any([signal, read.signal]) });
          if (!response.ok || Number(response.headers.get("content-length")) !== grant.size) {
            void response.body?.cancel().catch(() => {});
            throw new Error("backup_unavailable");
          }
          return Buffer.from(await response.arrayBuffer());
        },
      };
    },
  }), { workspace: latest.address.workspace, accessEpoch: "" });
  const restored = await bringBack(saves, plan, signal);
  return saves.olderUnavailable ? { ...restored, failed: restored.failed + 1 } : restored;
}

// Runs on the stopped worker's machine. The stock credential is sent only to
// the configured control plane. Storage gets single-object, short-lived URLs.
export async function runOnMachine(input: MachineInput, token: string, budget: Budget, request = fetch) {
  const endpoint = new URL(input.url);
  check(endpoint.protocol === "https:");
  async function call(op: string, fields = {}, signal = budget.signal) {
    budget.check();
    const result = await request(endpoint, { method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ op, id: input.id, ...fields }) });
    check(result.ok);
    return result.json();
  }
  const started = performance.now();
  const ticket = await call("ticket") as MachineTicket;
  const remaining = Math.floor(Math.min(budget.end, started + ticket.remainingMs) - performance.now());
  check(remaining > 0);
  return withinBudget(budget.signal, scoped => writeTicket(ticket, request, scoped, async upload => {
    const answer = await call("finish", { lastUse: ticket.snapshot.lastUse, upload }, scoped.signal);
    check(answer && typeof answer === "object" && "ok" in answer && answer.ok === true);
  }), remaining);
}

async function writeTicket(ticket: MachineTicket, request: typeof fetch, budget: Budget, finish: (upload?: unknown) => Promise<void>) {
  const { snapshot, address, envelope } = ticket;
  let bytes = 0, omitted = 0;
  const result = await writeOnMachine(read => ({
    snapshot: async () => snapshot,
    recheck: async () => { budget.check(); }, // finish rechecks the database under the lock
    finish: () => finish(),
    async load(object, listOnly) {
      const slot = object === snapshot.latest ? ticket.latest : ticket.older;
      check(listOnly && slot?.address.object === object);
      return { address: slot.address, digest: "", size: slot.listBytes,
        unlock: async () => Buffer.from(slot.key, "base64url"),
        async get() {
          const range = `0-${slot.listBytes - 1}`;
          const response = await request(slot.url, { redirect: "error", signal: read.signal, headers: { Range: "bytes=" + range } });
          if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${range}/${slot.size}` ||
              Number(response.headers.get("content-length")) !== slot.listBytes) {
            void response.body?.cancel().catch(() => {});
            throw new Error("backup_list_unavailable");
          }
          return Buffer.from(await response.arrayBuffer());
        },
      };
    },
    async begin() {
      return { address, key: Buffer.from(ticket.key, "base64url"), prepare(receipt, keep) {
        return {
          async put(data) {
            check(data.buffer instanceof ArrayBuffer);
            bytes = data.length;
            const response = await request(ticket.url, { method: "PUT", headers: { "If-None-Match": "*" },
              signal: budget.signal, redirect: "error", body: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) });
            void response.body?.cancel().catch(() => {});
            check(response.ok);
          },
          confirm: () => finish({ ...receipt, envelope, ...(keep && { keep: keep === snapshot.latest ? "latest" : "older" }) }),
        };
      } };
    },
  }), ticket.plan, budget, count => { omitted = count; });
  return { result, bytes, omitted };
}
