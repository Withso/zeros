import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { GithubAgreements } from "../github-agreements";

it("requires an explicit answer per host and repository and asks again after either name changes", async () => {
  const root = tempDir();
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const key = { hostId: randomUUID(), profileId: randomUUID(), pairingAlias: randomUUID(), repositoryId: "web" };
  const request = { ...key, project: "owner/.github" };
  const ask = vi.fn(async () => true);
  expect(await new GithubAgreements(root).allows(request)).toBe(false);
  const approvals = new GithubAgreements(root, ask);
  expect(await Promise.all([approvals.allows(request), approvals.allows(request)])).toEqual([true, true]);
  expect(ask).toHaveBeenCalledOnce();
  const restart = new GithubAgreements(root);
  expect(await restart.allows(request)).toBe(true);
  for (const changed of [{ hostId: randomUUID() }, { pairingAlias: randomUUID() }, { repositoryId: "docs" }])
    expect(await restart.allows({ ...request, ...changed })).toBe(false);
  expect(await restart.allows({ ...request, project: "other/repo" })).toBe(false);
  expect(await restart.allows(request)).toBe(false);
  expect(await approvals.allows(request)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(2);
});
