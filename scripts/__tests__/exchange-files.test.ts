import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { startFile, transitionFile } from "../internal-release/standalone.mjs";
import { addExchangeList, exchangeList, waitingFile } from "../internal-release/exchange-files.mjs";

const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const pair = (n: number) => ({ node: sha(node(n)), program: sha(program(n)) });
const node = (n: number) => `#!/bin/sh\n# Node ${n}\nshift; cat "$1"\n`;
const program = (n: number) => "Program " + n;
function folder() {
  const path = mkdtempSync(join(tmpdir(), "release-parts-"));
  onTestFinished(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

it("leaves a version alone by default and pins the final standalone files when asked", () => {
  const dir = folder(), version = join(dir, "zeros.cjs");
  for (const name of ["zeros.cjs", "manager.cjs", "node", "zeros", "NODE-LICENSE"]) writeFileSync(join(dir, name), name);
  addExchangeList(dir, "linux", false);
  expect(readFileSync(version, "utf8")).toBe("zeros.cjs");
  expect(exchangeList(readFileSync(version), "linux")).toBeNull();
  addExchangeList(dir, "linux", true);
  const data = readFileSync(version);
  expect(exchangeList(data, "linux")).toEqual(["node", "manager.cjs", "NODE-LICENSE", "zeros"]
    .map(name => ({ name, bytes: name.length, digest: sha(name) })));
  expect(() => exchangeList(data, "win32")).toThrow();
  expect(() => exchangeList(Buffer.from(data.toString().replace("manager.cjs", "../manager")), "linux")).toThrow();
});

it("keeps all Windows command offsets and both pairs of fingerprints", () => {
  const old = pair(1), next = pair(2);
  const before = startFile("win32", old.node, old.program), both = transitionFile("win32", old, next);
  expect(both.split("\r\n").map(line => line.length)).toEqual(before.split("\r\n").map(line => line.length));
  expect(both).toContain(old.node + " " + next.node);
  expect(both).toContain(old.program + " " + next.program);
});

it.skipIf(process.platform === "win32")("starts each mix on Unix and refuses a third file", () => {
  const dir = folder(), start = join(dir, "zeros");
  writeFileSync(start, transitionFile(process.platform, pair(1), pair(2)), { mode: 0o700 });
  for (const runtime of [1, 2, 3]) for (const manager of [1, 2, 3]) {
    writeFileSync(join(dir, "node"), node(runtime), { mode: 0o700 });
    writeFileSync(join(dir, "zeros.cjs"), program(manager));
    const result = spawnSync(start, ["build-version"], { encoding: "utf8" });
    if (manager === 3 || runtime === 3) expect(result.status).not.toBe(0);
    else expect([result.status, result.stdout]).toEqual([0, program(manager)]);
  }
});

it("keeps every Windows line at its place, so that cmd reads on in the finished start file", () => {
  const before = pair(1), after = pair(2), target = Number.MAX_SAFE_INTEGER;
  const final = startFile("win32", after.node, after.program).split("\r\n");
  const temporary = transitionFile("win32", before, after, target).split("\r\n");
  expect(temporary.map(line => line.length)).toEqual(final.map(line => line.length));
  // What was typed runs from a line that both files have, whether or not the exchange could be finished.
  const clean = final.indexOf(":clean");
  expect(temporary.slice(clean)).toEqual(final.slice(clean));
  expect(temporary.slice(0, clean).filter(line => line.includes("%*") || line.includes("goto :clean"))).toEqual([]);
  const finish = temporary[clean - 1]!;
  for (const [name, hash] of [["worker-node", after.node], ["worker-program", after.program]] as const)
    expect([finish.includes(waitingFile(name)), finish.includes(hash)]).toEqual([true, true]);
  // It neither takes what is piped into the command nor adds to what the command says.
  expect(finish.trimEnd()).toMatch(/ --finish'\).*<nul >nul 2>&1$/);
  expect(temporary.slice(0, clean - 1).join("\n")).toMatch(/set "NODE_COMPILE_CACHE="[^]*set "NODE_OPTIONS="&set "NODE_PATH="/);
  expect(temporary).toContain(("rem zeros-exchange " + target).padEnd(final[6]!.length));
});
