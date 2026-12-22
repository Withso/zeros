import { afterEach, expect, it, vi } from "vitest";

const power = vi.hoisted(() => ({ held: 0 }));
vi.mock("../../power-assertion", () => ({ holdPower: () => { power.held++; return { release: () => { power.held--; } }; } }));

import { runHostCli } from "../cli";
import { cleanUpHostProcesses, provisioned } from "./host-process-fixtures";
import { describeDirectHost } from "./profile-fixtures";

afterEach(cleanUpHostProcesses);

describeDirectHost("host start", () => {
  it("keeps the computer awake while it serves, and only then", async () => {
    const { profile } = provisioned();
    let whileServing: number | undefined;
    const io = { out() {}, err() {} };
    expect(await runHostCli(["start", "--profile", profile], {
      io, untilStopped: async () => { whileServing = power.held; },
    })).toBe(0);
    expect(whileServing).toBe(1);
    expect(power.held).toBe(0);

    expect(await runHostCli(["start", "--profile", profile], { io, onReady: () => { throw new Error("failed while serving"); } })).toBe(1);
    expect(power.held).toBe(0);
  });
});
