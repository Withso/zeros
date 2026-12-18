import { randomUUID } from "node:crypto";
import { linkSync, mkdtempSync, readdirSync, realpathSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { hostLaunchKeys } from "../host-launch-keys";
import { fixtureSealing } from "./controller-fixtures";

it("isolates each installation and account, refuses missing and damaged credentials and never overwrites a winning provision", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keys-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const sealing = fixtureSealing();
  const options = { userData: dir, account: "owner", installation: randomUUID(), environment: "staging" as const, sealing };
  const resume = () => hostLaunchKeys(options, "resume");
  await expect(resume()).rejects.toThrow();
  const winners = await Promise.allSettled([hostLaunchKeys(options, "provision"), hostLaunchKeys(options, "provision")]);
  expect(winners.filter(result => result.status === "fulfilled")).toHaveLength(1);
  const first = await resume();
  const original = first.unlock.toString("base64url");
  const files = () => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".launch"));
  const file = join(dir, files()[0]!);
  if (process.platform === "win32") expect(basename(file)).toMatch(/^[0-9a-f]{64}\.launch$/);
  const ciphertext = readFileSync(file);
  expect(ciphertext.includes(original)).toBe(false);
  expect(ciphertext.includes(first.roomKey.publicKey)).toBe(false);
  first.unlock.fill(0);
  const partial = join(dirname(file), "." + basename(file, ".launch") + "." + randomUUID() + ".tmp");
  linkSync(file, partial);
  if (process.platform === "win32") {
    // Windows publishes by no-replace move. A second name is never a crash remnant.
    await expect(resume()).rejects.toThrow();
    unlinkSync(partial);
  }
  const restored = await resume();
  expect(readdirSync(dirname(file))).not.toContain(basename(partial));
  expect(restored.unlock.toString("base64url") === original).toBe(true);
  expect(restored.roomKey.publicKey).toBe(first.roomKey.publicKey);
  sealing.setAvailable(false);
  await expect(resume()).rejects.toThrow();
  sealing.setAvailable(true);
  await expect(hostLaunchKeys({ ...options, account: "other" }, "resume")).rejects.toThrow();
  await hostLaunchKeys({ ...options, account: "other" }, "provision");
  const other = files().find(name => join(dir, name) !== file)!;
  writeFileSync(file, readFileSync(join(dir, other)));
  await expect(resume()).rejects.toThrow();
  writeFileSync(file, "damaged");
  await expect(resume()).rejects.toThrow();
  await expect(hostLaunchKeys(options, "provision")).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("damaged");
}, 120_000);
