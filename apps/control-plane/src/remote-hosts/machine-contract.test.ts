import { randomUUID } from "node:crypto";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import * as mirror from "./machine-contract.js";

let protocol: Record<string, unknown>;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("remote-machines.ts", root).href);
});

it("has the same names, limits, fields and proofs as the host's and the app's", () => {
  expect(Object.keys(mirror).sort()).toEqual(Object.keys(protocol).sort());
  const id = randomUUID(), sample = { accountId: id, organizationId: null, hostId: id, profileId: id, machineId: id, at: 5 };
  for (const [name, value] of Object.entries(mirror) as [string, unknown][]) {
    const theirs = protocol[name];
    if (value instanceof z.ZodType) expect([name, z.toJSONSchema(value)]).toEqual([name, z.toJSONSchema(theirs as z.ZodType)]);
    else if (typeof value === "function") expect([name, value(sample)]).toEqual([name, (theirs as typeof value)(sample)]);
    else expect([name, value]).toEqual([name, theirs]);
  }
});
