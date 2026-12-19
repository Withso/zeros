// Owner side of the second-account check in README.md. Windows only; never part of a test run.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { HostAdmin } from "../../admin";
import { callHostAdmin, HostAdminChannel, hostAdminPaths, type HostStatus } from "../../admin-channel";
import { hostProfileLayout } from "../../profile";
import { openHostProfile } from "../../start";
import { createPrivateWindowsProfile } from "../../windows-profile";

async function main() {
  if (process.platform !== "win32") throw new Error("Run this on Windows.");
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-admin-check-")));
  const root = path.join(base, "profile");
  createPrivateWindowsProfile(root);
  openHostProfile({ root }).release();
  const layout = hostProfileLayout(root);
  const status = { profileRoot: layout.root } as HostStatus;
  const channel = new HostAdminChannel({ profileRoot: layout.root, runtimeDir: layout.runtimeDir, admin: {} as HostAdmin, status: () => status });
  await channel.start();
  try {
    const answer = await callHostAdmin(layout.root, { op: "status" });
    if (!answer.ok || !("status" in answer)) throw new Error("The owner got no proven answer.");
    console.log(JSON.stringify({ pipe: channel.socketPath, endpoint: hostAdminPaths(layout.runtimeDir).endpointFile }));
    console.log("Owner check passed. Run other-account.ps1 as the second account, then press Enter here.");
    await new Promise(resolve => createInterface({ input: process.stdin }).once("line", resolve));
  } finally {
    await channel.stop();
    rmSync(base, { recursive: true, force: true });
  }
}

main().then(() => process.exit(0), error => { console.error(error instanceof Error ? error.message : error); process.exit(1); });
