import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
vi.mock("../../../src/engine/host/private-file", async original => {
  const actual = await original<typeof import("../../../src/engine/host/private-file")>();
  return { ...actual, removePrivateFile: vi.fn(actual.removePrivateFile) };
});
import { removePrivateFile } from "../../../src/engine/host/private-file";
import { OwnMachines } from "../own-machines";

const RELAY = "https://relay.example.test", removal = { body: "{}", proof: "A".repeat(86) };
type Reply = { status: number; code?: string; data: unknown } | undefined;

function setup() {
  const folder = mkdtempSync(join(tmpdir(), "own-")), account = randomUUID(), machineId = randomUUID();
  chmodSync(folder, 0o700);
  onTestFinished(() => { vi.unstubAllGlobals(); rmSync(folder, { recursive: true, force: true }); });
  const said: string[] = [], waits: number[] = [], relay = { answers: [] as Array<number | undefined> };
  let zeros: (what: string) => Reply = () => ({ status: 200, data: { removal } });
  vi.stubGlobal("fetch", async (url: string) => {
    expect(url).toBe(RELAY + "/issuer/remove");
    const status = relay.answers.shift();
    said.push(`relay ${status}`);
    if (!status) throw new Error("Offline");
    return new Response(null, { status });
  });
  const open = () => new OwnMachines({ account, folder, relay: RELAY, wait: async ms => { waits.push(ms); },
    request: async (method, path, body) => {
      const what = method === "DELETE" ? "delete" : (body as { freed?: true }).freed ? "freed" : "release";
      expect(path).toBe(`/v1/remote-hosts/machines/${machineId}` + (what === "delete" ? "" : "/release"));
      said.push(what);
      const reply = zeros(what);
      if (!reply) throw new Error("Offline");
      return reply;
    } });
  const file = join(folder, `removed-computers-${account}.json`);
  const leaving = join(folder, `leaving-computers-${account}.json`);
  return { folder, leaving: () => existsSync(leaving) ? JSON.parse(readFileSync(leaving, "utf8")) as string[] : [], machineId, said, waits, relay, open, noted: () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as string[] : [], answer: (next: typeof zeros) => { zeros = next; } };
}

it.each([204, 404, 409])("ends the access first and then frees the room, which Relay answers with %s", async status => {
  const w = setup(), own = w.open();
  w.relay.answers = [status];
  expect(await own.remove(w.machineId)).toBe(true);
  expect(w.noted()).toEqual([w.machineId]);
  await own.settled();
  expect([w.said, w.noted()]).toEqual([["release", `relay ${status}`, "freed"], []]);
});

it("doesn't wait for Relay, asks for a new signature each time, and goes on at the next start", async () => {
  const w = setup(), own = w.open();
  w.relay.answers = [undefined, 503, 401, 503];
  expect(await own.remove(w.machineId)).toBe(true);
  await own.settled();
  expect(w.said.filter(what => what === "release")).toHaveLength(4);
  expect([w.waits, w.noted()]).toEqual([[1_000, 3_000, 9_000], [w.machineId]]);
  w.said.length = 0;
  w.relay.answers = [204];
  const next = w.open();
  next.resume();
  next.resume();
  await next.settled();
  expect([w.said, w.noted()]).toEqual([["release", "relay 204", "freed"], []]);
});

it.each([["Zeros has no room for it", { status: 200, data: { removal: null } }], ["Zeros forgot it", { status: 404, code: "not_found", data: null }]] as const)("is done at once when %s", async (_, reply) => {
  const w = setup(), own = w.open();
  w.answer(() => reply);
  expect(await own.remove(w.machineId)).toBe(true);
  await own.settled();
  expect([w.said, w.noted()]).toEqual([["release"], []]);
});

it("says so when it may still have access, after a second try", async () => {
  const w = setup(), own = w.open();
  for (const reply of [undefined, { status: 503, data: null }, { status: 429, data: null }] as const) {
    w.said.length = 0;
    w.answer(() => reply);
    expect(await own.remove(w.machineId)).toBe(false);
    expect([w.said, w.noted()]).toEqual([["release", "release"], []]);
  }
});

it("removes it from an older Zeros, which keeps no rooms", async () => {
  const w = setup(), own = w.open();
  w.answer(what => what === "delete" ? { status: 204, data: null } : { status: 404, data: null });
  expect(await own.remove(w.machineId)).toBe(true);
  w.answer(() => ({ status: 404, data: null }));
  expect(await own.remove(w.machineId)).toBe(false);
});

it("writes down that this computer leaves, and keeps that until Zeros has answered", async () => {
  const w = setup(), own = w.open();
  expect(own.leaving).toBe(false);
  expect(await own.leave()).toBe(true);
  expect(w.said).toEqual([]);
  own.leaves(w.machineId);
  own.leaves(w.machineId);
  expect([own.leaving, w.leaving(), w.said]).toEqual([true, [w.machineId], []]);
  for (const reply of [undefined, { status: 503, data: null }, { status: 403, code: "forbidden", data: null }] as const) {
    w.answer(() => reply);
    expect(await own.leave()).toBe(false);
    expect(w.leaving()).toEqual([w.machineId]);
  }
  // The next start of the app.
  const next = w.open();
  expect(next.leaving).toBe(true);
  w.said.length = 0;
  w.answer(() => ({ status: 200, data: { removal } }));
  // Relay doesn't answer, which nobody waits for.
  expect(await Promise.all([next.leave(), next.leave()])).toEqual([true, true]);
  expect([next.leaving, w.leaving(), w.noted()]).toEqual([false, [], [w.machineId]]);
  await next.settled();
  expect(w.said.filter(what => what === "release")).toHaveLength(4);
});

it.each([["Zeros forgot it", () => ({ status: 404, code: "not_found", data: null })], ["an older Zeros removed it", (what: string) => ({ status: what === "delete" ? 204 : 404, data: null })]] as const)("has left the account when %s", async (_, answer) => {
  const w = setup(), own = w.open();
  w.answer(answer);
  own.leaves(w.machineId);
  expect(await own.leave()).toBe(true);
  expect([w.leaving(), w.noted()]).toEqual([[], []]);
});

it("says at once when it can't be written down that this computer leaves", () => {
  const w = setup(), own = w.open();
  rmSync(w.folder, { recursive: true });
  expect(() => own.leaves(w.machineId)).toThrow();
});

it("hasn't left as long as that is written down: the next start would go on with it", async () => {
  const w = setup(), own = w.open();
  own.leaves(w.machineId);
  w.answer(() => ({ status: 404, code: "not_found", data: null }));
  vi.mocked(removePrivateFile).mockImplementationOnce(() => { throw new Error("EACCES"); });
  expect([await own.leave(), own.leaving]).toEqual([false, true]);
  expect([await own.leave(), own.leaving]).toEqual([true, false]);
});
