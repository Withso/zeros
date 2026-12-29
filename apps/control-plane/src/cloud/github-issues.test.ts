import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("reads issues exactly as the desktop's own copy does", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  const [own, desktops] = await Promise.all([new URL("./github-issues.ts", import.meta.url), new URL("github-issues.ts", root)].map(url => readFile(url, "utf8")));
  expect(own).toBe(desktops);
});
