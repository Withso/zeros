import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import * as local from "./contract.js";

it("mirrors the strict registration wire contract and bounds in the public package", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  const shared: typeof local = await import(new URL("ios-push.ts", root).href);
  expect(shared.IOS_PUSH_FEATURE).toBe(local.IOS_PUSH_FEATURE);
  expect(shared.IOS_PUSH_INSTALLATION_LIMIT).toBe(local.IOS_PUSH_INSTALLATION_LIMIT);
  expect(shared.IOS_PUSH_ACTIVITY_LIMIT).toBe(local.IOS_PUSH_ACTIVITY_LIMIT);
  const installationId = randomUUID(), sample = Buffer.from("fake-fixture-only").toString("hex");
  const row = { installationId, deviceToken: sample, apnsEnvironment: "sandbox", bundleId: "build.zeros.ios.alpha", appVersion: "1.2.3-rc.1+8" };
  for (const schema of [shared, local]) {
    for (const value of [sample, sample.toUpperCase(), "00", "ab".repeat(256)])
      expect(schema.IosPushInstallationSchema.safeParse({ ...row, deviceToken: value }).success).toBe(true);
    for (const patch of [
      { installationId: "bad" }, { appVersion: "01.2.3" }, { appVersion: "1.2.3-alpha.01" },
      { appVersion: "1.2.3+" + "a".repeat(123) }, { apnsEnvironment: "alpha" }, { bundleId: "build.other" },
      { deviceToken: "a" }, { deviceToken: "zz" }, { deviceToken: "aa".repeat(257) }, { extra: true },
    ]) expect(schema.IosPushInstallationSchema.safeParse({ ...row, ...patch }).success).toBe(false);
    const activity = { installationId, activityId: "a-b_c.1", token: sample };
    expect(schema.IosPushActivitySchema.safeParse(activity).success).toBe(true);
    for (const id of ["", "a".repeat(129), "a/b", "a\n"]) expect(schema.IosPushActivitySchema.safeParse({ ...activity, activityId: id }).success).toBe(false);
    expect(schema.IosPushActivitySchema.safeParse({ ...activity, apnsEnvironment: "production" }).success).toBe(false);
    expect(schema.IosPushReplySchema.safeParse({ ok: true }).success).toBe(true);
    expect(schema.IosPushReplySchema.safeParse({ ok: true, token: sample }).success).toBe(false);
    expect(schema.IosPushActivityPath.safeParse({ installationId, activityId: "example" }).success).toBe(true);
    expect(schema.IosPushInstallationPath.safeParse({ installationId, activityId: "example" }).success).toBe(false);
    expect(schema.IosPushErrorSchema.safeParse({ error: "not_found" }).success).toBe(true);
    expect(schema.IosPushErrorSchema.safeParse({ error: { code: "client_upgrade_required", message: "Update", minimumVersion: "1.2.0" } }).success).toBe(true);
  }
});

it("rejects only whole dot segments in both activity body and path schemas", async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
  const shared: typeof local = await import(new URL("ios-push.ts", root).href);
  const installationId = randomUUID();
  for (const schema of [local, shared]) {
    for (const activityId of [".", "..", "...", ".a", "a..", "a.b"]) {
      const allowed = activityId !== "." && activityId !== "..";
      const path = { installationId, activityId };
      expect(schema.IosPushActivityPath.safeParse(path).success).toBe(allowed);
      expect(schema.IosPushActivitySchema.safeParse({ ...path, token: "00" }).success).toBe(allowed);
    }
  }
});
