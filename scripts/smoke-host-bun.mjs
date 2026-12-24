// The desktop controller stays on Node. Bun runs the host and its Relay connector.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.platform !== "linux") throw new Error("Host recovery requires Linux.");
const tests = "apps/desktop/electron/remote-hosts/__tests__";
const dir = mkdtempSync(join(tmpdir(), "zeros-host-bun-"));
const binary = join(dir, "host");
function recover(compiled) {
  console.log("Host recovery under Bun", compiled ? "(single file)" : "(source)");
  execFileSync("pnpm", ["test:git", tests + "/host-recovery.test.ts", "--bail=1"], {
    stdio: "inherit",
    env: { ...process.env, ZEROS_TEST_RECOVERY_BUN: "bun", ZEROS_TEST_RECOVERY_BINARY: compiled ? binary : "" },
  });
}
try {
  execFileSync("bun", [tests + "/fixtures/recovery-sqlite.ts"], { stdio: "inherit" });
  recover(false);
  execFileSync("bun", ["build", tests + "/fixtures/recovery-host-child.ts", "--compile", "--external", "node-pty",
    "--no-compile-autoload-dotenv", "--outfile", binary], { stdio: "inherit" });
  recover(true);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
