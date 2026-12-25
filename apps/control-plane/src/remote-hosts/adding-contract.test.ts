import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import * as mirror from "./adding-contract.js";

let protocol: Record<string, unknown>;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("remote-adding.ts", root).href);
});

it("has the same names, limits, fields and digest as the computer's and the app's, and can't seal or open", () => {
  expect(Object.keys(protocol).filter(name => !(name in mirror)).sort()).toEqual(["newSealKey", "openForWish", "sealForWish"]);
  for (const [name, value] of Object.entries(mirror) as [string, unknown][]) {
    const theirs = protocol[name];
    if (value instanceof z.ZodType) expect([name, z.toJSONSchema(value)]).toEqual([name, z.toJSONSchema(theirs as z.ZodType)]);
    else if (typeof value === "function") expect([name, value("a wish")]).toEqual([name, (theirs as typeof value)("a wish")]);
    else expect([name, value]).toEqual([name, theirs]);
  }
});
