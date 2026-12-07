import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error The sync script is untyped JavaScript.
import { vendoredGithubReads } from "../../scripts/sync-github-reads.mjs";

const repository = resolve(import.meta.dirname, "../../../..");

it("keeps the worker's copy of the control plane's GitHub PR reads identical to their source", async () => {
  const files = await vendoredGithubReads(repository) as Map<string, string>;
  expect([...files.keys()].sort()).toEqual(["github-api.ts", "github-availability.ts", "github-http.ts", "github-review-api.ts", "http-error.ts"]
    .map(name => `apps/cloud-worker/src/github/vendor/${name}`));
  for (const [file, content] of files)
    expect(await readFile(join(repository, file), "utf8"), `${file} is stale: run node apps/cloud-worker/scripts/sync-github-reads.mjs`).toBe(content);
});
