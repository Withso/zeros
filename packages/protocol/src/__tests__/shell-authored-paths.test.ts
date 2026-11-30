import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { authoredPathsFromShellCommand, backgroundWritePathsFromShellCommand } from "../shell-authored-paths";

it("only takes unambiguous background copy destinations as write evidence", () => {
  expect(backgroundWritePathsFromShellCommand("cp source.txt result.txt", "/repo", "/repo"))
    .toEqual([{ path: "result.txt", kind: "edit" }]);
  expect(backgroundWritePathsFromShellCommand("cp -t output source.txt; printf output > result.txt", "/repo", "/repo"))
    .toEqual([{ path: "result.txt", kind: "edit" }]);
});

it("metadata-only background commands do not authorize Reset of file contents", () => {
  expect(backgroundWritePathsFromShellCommand("touch -m existing.txt; chmod +x other.txt", "/repo", "/repo"))
    .toEqual([]);
});

describe("shell command-name normalization", () => {
  it.each(["touch", "(((touch)))", "(((/usr/bin/touch)))", "touch)))"])(
    "retains named mutations for %s",
    (command) => {
      expect(authoredPathsFromShellCommand(`${command} edited.txt`, "/repo", "/repo"))
        .toEqual([{ path: "edited.txt", kind: "edit" }]);
    },
  );

  it("does not infer mutations from empty or unknown command names", () => {
    expect(authoredPathsFromShellCommand("((())) ignored.txt; unknown))) ignored.txt", "/repo", "/repo"))
      .toEqual([]);
  });

  it("bounds parsing of long non-matching parenthesis runs without losing later edits", () => {
    // Run out of process so a parser regression cannot hang Vitest; the deadline includes cold TS loading.
    const moduleUrl = new URL("../shell-authored-paths.ts", import.meta.url).href;
    const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import { authoredPathsFromShellCommand } from ${JSON.stringify(moduleUrl)};
      const command = ")".repeat(500_000) + "x ignored.txt; touch edited.txt";
      process.stdout.write(JSON.stringify(authoredPathsFromShellCommand(command, "/repo", "/repo")));
    `], { encoding: "utf8", timeout: 8_000 });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ path: "edited.txt", kind: "edit" }]);
  });
});
