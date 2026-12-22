// Upgrades disposable, populated older profiles with the built engine and the
// host package's own entry, kills them at each step, and recovers them.
// Linux only, after `pnpm build:engine`.
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  check, KEPT, rows, sameRows, version, copies, restore, digest, killed, refused, localProfile, serveLocal, writeChat,
  hostProfile, hostArgs, stored, serveHostProfile, settledOpen, checkHost, ZEROS, ZEROS_FROM, HOST, HOST_FROM, built, migrationBackups, writeReceipt, hasReceipt, runCases,
} from "./profile-recovery-fixtures.mjs";

async function localKill(step) {
  const profile = await localProfile("local-" + step, { large: step === "during-backup" });
  await killed(built.local, profile.args("start"), profile.env, step + ":zeros.db");
  const upgraded = step === "before-serve";
  copies(profile.file, ZEROS_FROM, step.endsWith("backup") ? 0 : 1);
  check(migrationBackups(profile.file).length === (step.endsWith("backup") ? 0 : 1), "an unfinished copy counts as a recovery copy");
  check(version(profile.file) === (upgraded ? ZEROS : ZEROS_FROM), "the kill left a schema between releases");
  sameRows(profile.before, profile.file, "after the kill");
  await serveLocal(profile, built.local);
  check(version(profile.file) === ZEROS, "the restart did not finish the upgrade");
  copies(profile.file, ZEROS_FROM);
  check(!readdirSync(dirname(profile.file)).some(name => name.endsWith(".partial")), "an unfinished copy was left");
  sameRows(profile.before, profile.file, "after the restart");
}

async function localIncompatible() {
  const profile = await localProfile("local-incompatible");
  await serveLocal(profile, built.local, writeChat(profile, "before-update"));
  const settled = rows(profile.file, KEPT);

  for (let attempt = 0; attempt < 3; attempt++) await refused(built.localBroken, profile.args("start"), profile.env, "a broken upgrade served");
  check(version(profile.file) === ZEROS, "a failed upgrade changed the schema");
  for (const copy of migrationBackups(profile.file)) { check(version(copy) === ZEROS, "copy version"); sameRows(settled, copy, "in the copy"); }
  await serveLocal(profile, built.local, () => {}, { extra: ["before-update"] });
  sameRows(settled, profile.file, "after the failed upgrade");

  await serveLocal(profile, built.localLater, writeChat(profile, "after-update"), { crash: true, extra: ["before-update"] });
  const bytes = ["", "-wal"].map(suffix => digest(profile.file + suffix));
  await refused(built.local, profile.args("start"), profile.env, "an older engine opened a newer database");
  check(isDeepStrictEqual(bytes, ["", "-wal"].map(suffix => digest(profile.file + suffix))), "the refusal changed the newer database");

  await serveLocal(profile, built.localLater, () => {}, { crash: true, extra: ["before-update", "after-update"] });
  const aside = restore(profile.file, migrationBackups(profile.file).at(-1));
  await serveLocal(profile, built.local, async request => {
    check(!(await request("chats.list")).chats.some(chat => chat.id === "after-update"), "the restored copy is not the one from before the update");
  }, { extra: ["before-update"] });
  sameRows(settled, profile.file, "after the restore");
  const kept = rows(aside, ["chats"]).chats.rows.map(row => row[0]);
  check(kept.includes("after-update") && kept.includes("before-update"), "the set-aside database lost an acknowledged write");
}

async function hostKill(step, name) {
  const host = await hostProfile(`host-${step}-${name.slice(0, -3)}`, { large: step === "during-backup", marker: step !== "before-marker" });
  // Only a start without a marker writes one, and a protected start needs it already there.
  const markerRun = step === "before-marker";
  const args = markerRun ? hostArgs(host) : stored(host), program = markerRun ? built.local : built.host;
  await killed(program, args, host.env, `${step}:${name}`);
  const zerosDone = name === "host.db" || !["before-backup", "during-backup", "during-migration"].includes(step);
  const hostDone = ["before-marker", "before-serve"].includes(step);
  check(version(host.file) === (zerosDone ? ZEROS : ZEROS_FROM) && version(host.hostFile) === (hostDone ? HOST : HOST_FROM), "the kill left a schema between releases");
  copies(host.file, ZEROS_FROM, zerosDone ? 1 : 0);
  copies(host.hostFile, HOST_FROM, hostDone ? 1 : 0);
  sameRows(host.before, host.file, "after the kill");
  sameRows(host.hostBefore, host.hostFile, "after the kill", settledOpen(host));
  if (markerRun) {
    check(!existsSync(host.markerFile), "a marker was published before the kill");
    // This build serves only test profiles, so it finishes the profile and then declines to serve it.
    await refused(program, args, host.env, "the fixture-only build served a protected profile");
  }
  await serveHostProfile(host, built.host);
  await checkHost(host);
}

async function hostIncompatible() {
  const host = await hostProfile("host-incompatible");
  // zeros.db upgrades first, so a host.db failure leaves the pair on two releases.
  for (let attempt = 0; attempt < 3; attempt++) await refused(built.hostBroken, stored(host), host.env, "a broken host upgrade served");
  check(version(host.file) === ZEROS && version(host.hostFile) === HOST_FROM, "a failed host upgrade changed host.db");
  const [copy] = copies(host.file, ZEROS_FROM);
  copies(host.hostFile, HOST_FROM);
  sameRows(host.before, copy, "in the zeros.db copy");
  // Restoring it puts both databases back on the release before, losing nothing: no host served in between.
  restore(host.file, copy);
  await serveHostProfile(host, built.host);
  await checkHost(host);

  await serveHostProfile(host, built.hostLater, { crash: true });
  const bytes = digest(host.hostFile);
  await refused(built.host, stored(host), host.env, "an older host opened a newer ledger");
  check(digest(host.hostFile) === bytes && version(host.hostFile) === HOST + 1, "the refusal changed the newer ledger");
  const acknowledged = { ...host.done, operationId: randomUUID(), state: "accepted" };
  writeReceipt(host.hostFile, acknowledged);
  await serveHostProfile(host, built.hostLater, { crash: true });
  check(hasReceipt(host.hostFile, acknowledged), "repairing forward lost a receipt");
  const aside = restore(host.hostFile, migrationBackups(host.hostFile).at(-1));
  await serveHostProfile(host, built.host);
  await checkHost(host);
  sameRows(host.hostBefore, aside, "in the set-aside ledger", settledOpen(host));
  // Why a ledger that served is repaired forward, not restored: the copy would let this operation run again.
  check(hasReceipt(aside, acknowledged) && !hasReceipt(host.hostFile, acknowledged), "the later receipt is not where the restore left it");
}

const cases = [
  ...["before-backup", "during-backup", "during-migration", "before-serve"].map(step => [`Local killed ${step}`, () => localKill(step)]),
  ["Local incompatible upgrade", localIncompatible],
  ...["before-backup", "during-backup", "during-migration"].flatMap(step => ["zeros.db", "host.db"].map(name => [`host killed ${step} (${name})`, () => hostKill(step, name)])),
  ...["before-marker", "before-serve"].map(step => [`host killed ${step}`, () => hostKill(step, "host.db")]),
  ["host incompatible upgrade", hostIncompatible],
];
await runCases("recovery", cases, ` (schemas ${ZEROS_FROM} to ${ZEROS}, host ${HOST_FROM} to ${HOST})`);
