import { expect, it } from "vitest";
import { z } from "zod";
import * as mirror from "./github-contract.js";

it("checks the same request, refusal and signature contexts as the host", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  const protocol = await import(new URL("remote-github.ts", root).href);
  expect(Object.keys(mirror).sort()).toEqual(Object.keys(protocol).sort());
  for (const [name, value] of Object.entries(mirror)) {
    if (value instanceof z.ZodType) expect(z.toJSONSchema(value)).toEqual(z.toJSONSchema(protocol[name]));
    else if (typeof value !== "function") expect(value).toEqual(protocol[name]);
  }
  for (const kind of ["intent", "request", "standing", "use"] as const)
    expect(mirror.remoteGithubSigned(kind, "test")).toEqual(protocol.remoteGithubSigned(kind, "test"));
});
