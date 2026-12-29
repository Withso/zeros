import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync, gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { captureSmallBackup } from "./capture.js";
import { fixture } from "./fixture.test-helper.js";
import { openArchive, sealArchive } from "./archive.js";
import { issueKey, unlockKey } from "./keys.js";
import { objectFor } from "./object.js";
import { restoreBranches, restoreEdits } from "./restore.js";

function setup() {
  const workspace = randomUUID(), keys = { currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } };
  const object = objectFor(workspace, randomUUID());
  const address = { workspace, object, madeAt: Date.UTC(2026, 11, 3), version: 2 as const };
  const envelope = issueKey(address, keys);
  return { address, keys, envelope, key: unlockKey(address, envelope, keys) };
}

it("recovers private files, omissions and the original date from authenticated bytes alone", async () => {
  const { address, keys, envelope, key } = setup();
  const { source, main, second, fresh } = fixture();
  writeFileSync(join(main, ".env"), "fixture value");
  writeFileSync(join(main, "private-omission"), Buffer.alloc(5_000_001));
  writeFileSync(join(second, "file"), "topic edit");
  const save = await captureSmallBackup([source]);
  const sealed = sealArchive(save.packed, address, key);
  expect(sealed.includes("fixture value") || sealed.includes("private-omission")).toBe(false);
  expect(sealArchive(save.packed, address, key).equals(sealed)).toBe(false);
  const rotated = { currentKeyVersion: 2, keys: { ...keys.keys, 2: randomBytes(32).toString("base64url") } };
  const opened = await openArchive(sealed, address, unlockKey(address, envelope, rotated));
  expect(opened.madeAt).toBe(address.madeAt);
  expect(opened.fingerprint).toBe(save.fingerprint);
  expect(opened.omitted).toEqual(save.omitted);
  for (const [branch, path, value] of [["main", ".env", "fixture value"], ["topic", "file", "topic edit"]] as const) {
    const target = fresh(branch + "-recovered");
    await restoreEdits(await restoreBranches(opened, source.id, target), "recovered/" + branch);
    expect(readFileSync(join(target, path), "utf8")).toBe(value);
  }
});

it("binds both encryption layers to the format, source workspace, object and original date", async () => {
  const { address, keys, envelope, key } = setup();
  const bytes = sealArchive((await captureSmallBackup([fixture().source])).packed, address, key);
  const other = randomUUID();
  for (const changed of [
    { ...address, workspace: other, object: objectFor(other, randomUUID()) },
    { ...address, object: objectFor(address.workspace, randomUUID()) },
    { ...address, madeAt: address.madeAt + 1 },
    { ...address, version: 1 as never },
  ]) {
    expect(() => unlockKey(changed, envelope, keys)).toThrow();
    await expect(openArchive(bytes, changed, key)).rejects.toThrow(/^backup_invalid$/);
  }
  const bad = Buffer.from(bytes);
  bad[40] = bad[40]! ^ 1;
  for (const blob of [bad, bytes.subarray(1), bytes.subarray(0, -1)]) {
    await expect(openArchive(blob, address, key)).rejects.toThrow(/^backup_invalid$/);
  }
  expect(() => unlockKey(address, { ...envelope, keyVersion: 2 }, keys)).toThrow();
  expect(() => unlockKey(address, { ...envelope, authTag: envelope.authTag.subarray(0, 8) }, keys)).toThrow();
});

it("refuses unsafe or malformed manifests and broken payloads without reflecting names", async () => {
  const { address, key } = setup();
  const { source, main } = fixture();
  writeFileSync(join(main, "private-name"), "private bytes");
  const bytes = gunzipSync((await captureSmallBackup([source])).packed);
  const start = bytes.indexOf(10) + 1;
  const header = bytes.toString("utf8", 0, start);
  for (const raw of [
    bytes.subarray(0, -1), Buffer.concat([bytes, Buffer.of(0)]),
    Buffer.from(bytes.toString().replace("private bytes", "changed bytes")),
    ...["../private-name", ".git/config", ".context/drive/a"].map(path =>
      Buffer.concat([Buffer.from(header.replace("private-name", path)), bytes.subarray(start)])),
    Buffer.from(header.replace('"version":2', '"version":1')), Buffer.from("private-name"),
  ]) {
    await expect(openArchive(sealArchive(gzipSync(raw), address, key), address, key)).rejects.toThrow(/^backup_invalid$/);
  }
});

it("includes the nonce, tag and sealed date in the workspace size limit", () => {
  const { address, key } = setup();
  expect(sealArchive(Buffer.alloc(20_000_000 - 36), address, key).length).toBe(20_000_000);
  expect(() => sealArchive(Buffer.alloc(20_000_000 - 35), address, key)).toThrow();
});
