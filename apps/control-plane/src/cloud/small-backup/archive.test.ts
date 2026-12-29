import { createHash, randomBytes, randomUUID } from "node:crypto";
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
  const sealed = sealArchive(save, address, key);
  expect(sealed.includes("fixture value") || sealed.includes("private-omission")).toBe(false);
  expect(sealArchive(save, address, key).equals(sealed)).toBe(false);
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
  const bytes = sealArchive(await captureSmallBackup([fixture().source]), address, key);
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
    const end = raw.indexOf(10) + 1;
    const head = gzipSync(raw.subarray(0, end));
    const packed = Buffer.concat([head, gzipSync(raw.subarray(end))]);
    const frame = { packed, headerBytes: head.length, fingerprint: createHash("sha256").update(raw).digest("hex") };
    await expect(openArchive(sealArchive(frame, address, key), address, key)).rejects.toThrow(/^backup_invalid$/);
  }
});

it("includes the nonce, tag and sealed date in the workspace size limit", () => {
  const { address, key } = setup();
  const packed = (size: number) => ({ packed: Buffer.alloc(size), headerBytes: 10, fingerprint: "0".repeat(64) });
  expect(sealArchive(packed(20_000_000 - 100), address, key).length).toBe(20_000_000);
  expect(() => sealArchive(packed(20_000_000 - 99), address, key)).toThrow();
});

it("authenticates the list alone and rejects swapping the remaining bytes", async () => {
  const { address, key } = setup();
  const { main, source } = fixture();
  writeFileSync(join(main, "note"), randomBytes(1_000_000));
  const save = await captureSmallBackup([source]);
  const first = sealArchive(save, address, key);
  const other = sealArchive(save, address, key);
  const size = first.readUInt32BE(0);
  expect(size).toBeLessThan(4096);
  const { openList } = await import("./archive.js");
  const list = await openList(first.subarray(0, size), address, key);
  expect(list.madeAt).toBe(address.madeAt);
  expect(list.fingerprint).toBe(save.fingerprint);
  expect(list).not.toHaveProperty("data");
  expect(list).not.toHaveProperty("packed");
  await expect(openList(first.subarray(0, size - 1), address, key)).rejects.toThrow(/^backup_invalid$/);
  await expect(openArchive(Buffer.concat([first.subarray(0, size), other.subarray(size)]), address, key)).rejects.toThrow(/^backup_invalid$/);
});
