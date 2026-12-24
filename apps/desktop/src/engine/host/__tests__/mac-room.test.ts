import { expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { provisionRoom } from "../relay-room";

it("waits for the engine to seal a new room before requesting the ticket", async () => {
  const origin = "http://127.0.0.1:9898";
  const next = (n: number) => randomBytes(n).toString("base64url");
  let reserved: object;
  const relay = vi.fn(async (action: string, request: unknown) => {
    if (action !== "reserve") throw new Error("Too early");
    reserved = { ...request as object, owner: next(32), slot: next(16), issuedAt: Date.now() };
    return { status: 200, data: { request: { body: "{}", proof: next(64) } } };
  });
  const stop = new AbortController();
  vi.stubGlobal("fetch", async () => Response.json({ status: "issued", reservation: reserved }));
  try {
    const save = vi.fn(async () => { await Promise.resolve(); throw new Error("Storage unavailable"); });
    await expect(provisionRoom(relay, { account: { origin } }, null, save, stop.signal)).rejects.toThrow("Storage unavailable");
    expect(save).toHaveBeenCalledOnce();
    expect(relay.mock.calls.map(([action]) => action)).toEqual(["reserve"]);
  } finally { vi.unstubAllGlobals(); }
});
