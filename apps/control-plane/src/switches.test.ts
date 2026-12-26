import { describe, expect, it } from "vitest";
import { switchesLine } from "./switches.js";

describe("the switches a server says at its start", () => {
  it("names each one that is set, sorted, and none that is missing or empty", () => {
    expect(switchesLine({ REMOTE_MACHINES_FOR: "staff", CLOUD_V2_ENABLED: " TRUE ", CLOUD_V2_RETENTION_ENABLED: "false", CLOUD_V2_BOTS_ENABLED: undefined, CLOUD_V2_FILE_LINKS: "" }))
      .toBe("[control-plane] switches: CLOUD_V2_ENABLED=true, CLOUD_V2_RETENTION_ENABLED=false, REMOTE_MACHINES_FOR=staff");
    expect(switchesLine({ CLOUD_V2_HISTORY_CADENCE: "conductor" })).toBe("[control-plane] switches: CLOUD_V2_HISTORY_CADENCE=conductor");
    expect(switchesLine({})).toBe("[control-plane] switches: none set");
  });

  it("says of any other value of ours only that it is set, and of others' nothing", () => {
    const line = switchesLine({ DATABASE_URL: "postgres://user:secret@127.0.0.1/db", REMOTE_RELAY_SECRET: "a".repeat(64), CLOUD_V2_SHARED_BASE_SNAPSHOT: "base-7",
      CLOUD_V2_ENABLED: "true\nREMOTE_RELAY_SECRET=x", "bad name=": "true", lower_case: "on", RAILWAY_TCP_PROXY: "true", CLOUD_V2_APP_ACCESS_CACHE: "shadow", ZEROS_CLOUD_TEAM_OWNERSHIP: "1", ZEROS_CLOUD_OTHER: "12" });
    expect(line).toBe("[control-plane] switches: CLOUD_V2_APP_ACCESS_CACHE=shadow, CLOUD_V2_ENABLED is set, CLOUD_V2_SHARED_BASE_SNAPSHOT is set, REMOTE_RELAY_SECRET is set, ZEROS_CLOUD_OTHER is set, ZEROS_CLOUD_TEAM_OWNERSHIP=1");
  });
});
