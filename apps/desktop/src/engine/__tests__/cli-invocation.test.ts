import path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { engineCliInvocation } from "../cli-invocation";

it("restarts a compiled profile owner without passing Bun's embedded entry as a user argument", () => {
  const execPath = path.resolve("Test App", "zeros-engine");
  for (const entry of [undefined, execPath, "/$bunfs/root/cli.js", "/$bunfs/root/zeros-engine"]) {
    expect(engineCliInvocation("engine", { execPath, entry, execArgv: ["--preload", "missing"] }))
      .toEqual({ executable: execPath, args: ["engine"] });
  }
});

it("keeps the source entry and resolves the engine loader before the child changes directories", () => {
  const cwd = path.resolve("test checkout");
  expect(engineCliInvocation("engine", {
    execPath: process.execPath, cwd, entry: "cli.ts", execArgv: ["--import", "./loader.mjs"],
  })).toEqual({ executable: process.execPath, args: [ "--import", pathToFileURL(path.join(cwd, "loader.mjs")).href,
    path.join(cwd, "cli.ts"), "engine" ] });
});
