import type { Budget } from "./deadline.js";
import type { Source } from "./format.js";
import { check } from "./git.js";
import type { Address } from "./object.js";
import type { Snapshot } from "./storage.js";
import { writeOnMachine } from "./transfer.js";

type ListGrant = { address: Address; size: number; listBytes: number; url: string; key: string };
export type MachineTicket = {
  plan: { sources: Source[]; projectRoot?: string };
  address: Address; snapshot: Snapshot; url: string; latest: ListGrant | undefined; older: ListGrant | undefined;
  key: string; envelope: { keyVersion: number; ciphertext: string; nonce: string; authTag: string };
};
export type MachineInput = { url: string; id: string };

// Runs on the stopped worker's machine. The stock credential is sent only to
// the configured control plane. Storage gets single-object, short-lived URLs.
export async function runOnMachine(input: MachineInput, token: string, budget: Budget, request = fetch) {
  const endpoint = new URL(input.url);
  check(endpoint.protocol === "https:");
  async function call(op: string, fields = {}) {
    budget.check();
    const result = await request(endpoint, { method: "POST", redirect: "error", signal: budget.signal,
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ op, id: input.id, ...fields }) });
    check(result.ok);
    return result.json();
  }
  const ticket = await call("ticket") as MachineTicket;
  const { snapshot, address, envelope } = ticket;
  let bytes = 0, omitted = 0;
  const finish = async (upload?: unknown) => {
    const answer = await call("finish", { lastUse: snapshot.lastUse, upload });
    check(answer && typeof answer === "object" && "ok" in answer && answer.ok === true);
  };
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
