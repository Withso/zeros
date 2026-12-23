import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, onTestFinished } from "vitest";
import { itDirectHost, windowsTimeout } from "./profile-fixtures";
import { peopleOnOneHost } from "./people-fixtures";

type Status = { files: { path: string }[]; untracked?: string[]; indexFingerprint: string };

itDirectHost("shows a workspace's owner the files an agent made there, and hides them from others without permission", async () => {
  const host = await peopleOnOneHost(["ann", "ben"], clean => onTestFinished(async () => { await clean(); })), id = await host.workspace("ann"), at = host.checkout(id);
  await host.share("ann", id, "shared", ["ben"]);
  writeFileSync(join(at, "made.ts"), "new\n");
  writeFileSync(join(at, ".env"), "KEY=planted\n");
  const status = (name: "ann" | "ben") => host.must<Status>(host.read(name, "git.status", id, { includeUntracked: true }));
  const may = async (name: "ann" | "ben") => (await host.must<{ may: { untrackedFiles: boolean } }>(host.read(name, "workspace.access", id))).may.untrackedFiles;
  const changed = async (name: "ann" | "ben") => (await host.must<{ changed: boolean }>(host.read(name, "git.hasChanges", id))).changed;

  expect([await may("ann"), (await status("ann")).untracked, await changed("ann")]).toEqual([true, ["made.ts"], true]);
  expect([await may("ben"), (await status("ben")).untracked, await changed("ben")]).toEqual([false, undefined, false]);
  expect((await host.operate("ben", "git.stashSave", id, { message: "ben's", expectedIndexFingerprint: (await status("ben")).indexFingerprint })).ok).toBe(false);
  expect(readFileSync(join(at, "made.ts"), "utf8")).toBe("new\n");

  host.services.controllers.setUntrackedFiles(host.principals.ben.controllerId, true);
  expect([await may("ben"), (await status("ben")).untracked]).toEqual([true, ["made.ts"]]);
  host.services.controllers.setUntrackedFiles(host.principals.ben.controllerId, false);
  expect((await status("ben")).untracked).toBeUndefined();
}, windowsTimeout(60_000));

itDirectHost("lets the new files go with the workspace when it changes hands", async () => {
  const host = await peopleOnOneHost(["ann", "ben"], clean => onTestFinished(async () => { await clean(); })), id = await host.workspace("ann");
  writeFileSync(join(host.checkout(id), "made.ts"), "new\n");
  await host.share("ann", id, "shared", ["ben"]);
  const untracked = async (name: "ann" | "ben") => (await host.must<Status>(host.read(name, "git.status", id, { includeUntracked: true }))).untracked;
  const { sharing } = await host.must<{ sharing: { ownerRevision: number } }>(host.read("ann", "workspace.access", id));
  await host.must(host.operate("ann", "workspace.reassign", id, {
    toAccountId: host.people.ben.accountId, expectedOwnerAccountId: host.people.ann.accountId, expectedOwnerRevision: sharing.ownerRevision,
  }));
  expect(await untracked("ben")).toEqual(["made.ts"]);
}, windowsTimeout(60_000));

itDirectHost("shows a person all new files on their own computer", async () => {
  const host = await peopleOnOneHost(["ann"], clean => onTestFinished(async () => { await clean(); }), true), id = await host.workspace("ann");
  writeFileSync(join(host.checkout(id), "made.ts"), "new\n");
  expect((await host.must<Status>(host.read("ann", "git.status", id, { includeUntracked: true }))).untracked).toEqual(["made.ts"]);
}, windowsTimeout(60_000));
