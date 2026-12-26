import { existsSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { windowsProgram } from "../../../../../../scripts/internal-release/windows-program.mjs";

/**
 * On Windows a terminal and a repository's scripts start through a small program (windows-terminal.cs), which a package has beside
 * its own. Here it's built where the source looks for it: every Windows has the compiler.
 */
export function terminalProgram(): string {
  const file = join(__dirname, "..", "terminal.exe"), built = `${file}.${process.pid}`;
  if (existsSync(file) && statSync(file).mtimeMs > statSync(join(__dirname, "..", "windows-terminal.cs")).mtimeMs) return file;
  writeFileSync(built, windowsProgram("windows-terminal.cs", "terminal.exe"));
  // Another test can have been quicker, and use it already.
  try { renameSync(built, file); } catch (error) { rmSync(built); if (!existsSync(file)) throw error; }
  return file;
}
