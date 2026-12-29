import { expect, it } from "vitest";
import { CloudV2WorkerActivitySchema } from "./contract.js";

it("agrees with the worker on the private, bounded activity extension", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  const protocol = await import(new URL("cloud-v2-relay.ts", root).href);
  const window = { id: "five-hour", usedPercent: 90, resetsAt: null };
  const reading = { loginRevision: "11", provider: "claude", observedAt: 1800014400000, plan: null, windows: [window] };
  for (const schema of [CloudV2WorkerActivitySchema, protocol.CloudV2WorkerActivitySchema]) {
    const value = { idle: false, planUsage: [reading] };
    expect(schema.safeParse(value).success).toBe(true);
    expect(schema.parse(value)).toEqual(value);
    expect(schema.parse({ idle: true })).toEqual({ idle: true });
    for (const invalid of [
      { ...reading, provider: "cursor" }, { ...reading, owner: "untrusted" }, { ...reading, plan: "unbounded text!" },
      { ...reading, observedAt: -1 }, { ...reading, windows: [] }, { ...reading, windows: [{ ...window, usedPercent: 101 }] },
      { ...reading, windows: [{ ...window, resetsAt: "in one hour" }] }, { ...reading, windows: [{ ...window, cycleId: "untrusted" }] },
    ]) expect(schema.safeParse({ idle: true, planUsage: [invalid] }).success).toBe(false);
    expect(schema.safeParse({ idle: true, planUsage: Array(30).fill(reading) }).success).toBe(false);
  }
});
