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
  expect(new GithubAgreements(root).agreed(request)).toBe(false);
  const approvals = new GithubAgreements(root, ask);
  expect(await Promise.all([approvals.allows(request), approvals.allows(request)])).toEqual([true, true]);
  expect(ask).toHaveBeenCalledOnce();
  const restart = new GithubAgreements(root);
  expect([restart.agreed(request), restart.agreed({ ...request, project: "other/repo" }), restart.agreed({ ...request, hostId: randomUUID() })]).toEqual([true, false, false]);
  expect(await restart.allows(request)).toBe(true);
  for (const changed of [{ hostId: randomUUID() }, { pairingAlias: randomUUID() }, { repositoryId: "docs" }])
    expect(await restart.allows({ ...request, ...changed })).toBe(false);
  expect(await restart.allows({ ...request, project: "other/repo" })).toBe(false);
  expect(await restart.allows(request)).toBe(false);
  expect(await approvals.allows(request)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(2);
});

it("keeps a no only to a question that the app asked by itself, and a press on Push still asks", async () => {
  const root = tempDir();
  onTestFinished(() => rmSync(root, { force: true, recursive: true }));
  const request = { hostId: randomUUID(), profileId: randomUUID(), pairingAlias: randomUUID(), repositoryId: "web", project: "me/web" };
  const answers = [false, false, false, true, false], ask = vi.fn(async () => answers.shift()!), at = () => new GithubAgreements(root);
  expect(await at().allows(request, ask)).toBe(false);
  expect(await at().allows(request, ask, true)).toBe(false);
  expect(await at().allows(request, ask, true)).toBe(false);
  expect(await at().allows(request)).toBe(false);
  expect(ask).toHaveBeenCalledTimes(2);
  // Another no to Push leaves it as it was.
  expect(await at().allows(request, ask)).toBe(false);
  expect(await at().allows(request, ask, true)).toBe(false);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(await at().allows(request, ask)).toBe(true);
  expect(await at().allows(request)).toBe(true);
  // Under another name it is another question.
  expect(await at().allows({ ...request, project: "me/else" }, ask, true)).toBe(false);
  expect(ask).toHaveBeenCalledTimes(5);
});
