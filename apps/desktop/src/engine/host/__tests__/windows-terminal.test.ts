import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { windowsWorkspaceShell } from "../windows-workspace-shell";
import { HostTerminals } from "../terminals";
import { createPrivateWindowsProfile } from "../windows-profile";

it.skipIf(process.platform === "win32")("does not open a Windows terminal through an ambient shell", () => {
  expect(() => windowsWorkspaceShell("cmd")).toThrow();
});

const helper = process.env.ZEROS_TEST_WINDOWS_PTY;
it.skipIf(!helper || process.platform !== "win32")("isolates a Windows pseudoconsole in a fresh, private workspace and ends its job", async () => {
  const parent = mkdtempSync(join(realpathSync(tmpdir()), "win-shell-"));
  onTestFinished(() => rmSync(parent, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
  const base = join(parent, "private");
  createPrivateWindowsProfile(base);
  const root = join(base, "work tree");
  mkdirSync(root);
  writeFileSync(join(base, "outside.txt"), "outside-sentinel");
  writeFileSync(join(root, ".git"), "private-metadata");
  writeFileSync(join(root, "README.md"), "inside-sentinel");
  const pool = new HostTerminals(windowsWorkspaceShell(helper!, code => console.error(code)));
  onTestFinished(() => pool.stop());
  const owner = { controllerId: randomUUID(), workspaceId: randomUUID(), bindingGeneration: 1, grantEpoch: 1 };
  let allowed = true;
  const { terminalId } = await pool.open(owner, root, { cols: 100, rows: 30 }, () => allowed);
  const write = (data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data } });
  const output = () => pool.list(owner, { terminalId }).output;
  write("type README.md\r");
  await expect.poll(output, { timeout: 5000 }).toContain("inside-sentinel");
  pool.control(owner, { operation: "PTY_RESIZE", params: { terminalId, cols: 115, rows: 35 } });
  write("type ..\\outside.txt\rtype .git\recho wrong > ..\\outside.txt\recho wrong > .git\recho result>proof.txt\r");
  await expect.poll(() => { try { return readFileSync(join(root, "proof.txt"), "utf8").trim(); } catch { return ""; } },
    { timeout: 5000 }).toBe("result");
  expect(output()).not.toContain("outside-sentinel");
  expect(output()).not.toContain("private-metadata");
  expect(readFileSync(join(base, "outside.txt"), "utf8")).toBe("outside-sentinel");
  expect(readFileSync(join(root, ".git"), "utf8")).toBe("private-metadata");
  allowed = false;
  expect(pool.list(owner, {})).toEqual({ terminals: [] });
  await pool.stop();
}, 30_000);
