import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Builds one of the host's small Windows programs with the compiler every Windows has. `winexe` has no console. */
export function windowsProgram(source, name, target = "exe") {
  const dir = mkdtempSync(join(tmpdir(), "zeros-helper-"));
  try {
    const out = join(dir, name);
    execFileSync(join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), [
      "/nologo", "/platform:x64", "/target:" + target, "/out:" + out, resolve("apps", "desktop", "src", "engine", "host", source),
    ], { timeout: 30000 });
    return readFileSync(out);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
