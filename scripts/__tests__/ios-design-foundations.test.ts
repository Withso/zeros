import { execFileSync } from "node:child_process";
import { it } from "vitest";

it("keeps native color assets and their readable text pairs in sync with both themes", () => {
  execFileSync("python3", ["apps/ios/Tools/design-colors.py", "--check"]);
});

it("keeps the native puzzle parity fixture in sync with the desktop model", () => {
  execFileSync(process.execPath, [
    "--import",
    "tsx",
    "scripts/__tests__/fixtures/ios-puzzle-vectors.ts",
    "--check",
  ]);
});
