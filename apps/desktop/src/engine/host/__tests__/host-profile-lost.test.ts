import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { hostProfileLayout } from "../profile";
import { hostServeSteps, serveHost } from "../serve";
import { cleanUpHostProcesses, provisioned, stopAfterTest } from "./host-process-fixtures";
import { describeDirectHost } from "./profile-fixtures";

afterEach(cleanUpHostProcesses);

describeDirectHost("a serving host whose profile folder is replaced", () => {
  it("ends without closing onto the replacement, and serves the original again", async () => {
    const world = provisioned();
    const { dataDir } = hostProfileLayout(world.profile);
    const profileLost = vi.fn();
    const running = await serveHost({ ...hostServeSteps({ root: world.profile }), ownershipCheckMs: 10, profileLost });
    stopAfterTest(() => running.stop());
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(profileLost).not.toHaveBeenCalled();

    const original = `${dataDir}.original`, copy = `${dataDir}.copy`;
    fs.cpSync(dataDir, copy, { recursive: true });
    fs.renameSync(dataDir, original);
    fs.renameSync(copy, dataDir);
    const replacement = fs.readdirSync(dataDir).sort();
    expect(replacement).toContain("host.db-wal");
    await vi.waitFor(() => expect(profileLost).toHaveBeenCalledTimes(1));
    await expect(running.stop()).rejects.toThrow("changed");
    expect(fs.readdirSync(dataDir).sort()).toEqual(replacement);

    fs.renameSync(dataDir, copy);
    fs.renameSync(original, dataDir);
    await running.stop();
    expect(fs.existsSync(path.join(dataDir, "engine-owner.lock"))).toBe(false);
  });
});
