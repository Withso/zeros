import { describe, expect, it } from "vitest";
import { retiredSwitches, switchesLine } from "./switches.js";

describe("the switches a server says at its start", () => {
  it("names ignored settings without values, including empty settings", () => {
    for (const name of retiredSwitches) for (const value of ["", "on", "true", "private"])
      expect(switchesLine({ [name]: value })).toBe(`[control-plane] switches: ${name} (ignored)`);
    expect(switchesLine({ CLOUD_V2_ENABLED: undefined })).toBe("[control-plane] switches: none set");
  });

  it("still reports active settings, without disclosing a secret", () => {
    const line = switchesLine({ DATABASE_URL: "postgres://user:secret@127.0.0.1/db", REMOTE_RELAY_SECRET: "a".repeat(64),
      CLOUD_V2_ENABLED: "true\nREMOTE_RELAY_SECRET=x", "bad name=": "true", lower_case: "on", RAILWAY_TCP_PROXY: "true",
      DATABASE_MIGRATIONS_ON_BOOT: "true", ZEROS_CLOUD_TEAM_OWNERSHIP: "1", ZEROS_CLOUD_OTHER: "12" });
    expect(line).toBe("[control-plane] switches: CLOUD_V2_ENABLED (ignored), DATABASE_MIGRATIONS_ON_BOOT=true, REMOTE_RELAY_SECRET is set, ZEROS_CLOUD_OTHER is set, ZEROS_CLOUD_TEAM_OWNERSHIP (ignored)");
  });
});
