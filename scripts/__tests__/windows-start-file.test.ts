import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { waitingFile } from "../internal-release/exchange-files.mjs";
import { transitionFile, windowsLauncher } from "../internal-release/standalone.mjs";

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
/** Says what it was given. Its uninstall leaves the two files that run at that moment, as the real one does; an exchange brings another start file. */
const PROGRAM = `const fs = require("fs"), path = require("path"), [what, code] = process.argv.slice(2);
if (what === "uninstall") fs.unlinkSync(path.join(__dirname, "zeros.cjs"));
else console.log(JSON.stringify(process.argv.slice(2)) + (process.env.NODE_OPTIONS ?? "none"));
if (what === "exchange") fs.writeFileSync(path.join(__dirname, "zeros.cmd"), "@echo again\\r\\n".repeat(500));
if (process.argv[4] === "slowly") require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 1500)"], { detached: true, stdio: "ignore" }).unref();
process.exitCode = Number(code ?? 0);`;

it("holds nothing but plain letters and Windows' line ends, which a command file needs", () => {
  const text = windowsLauncher("a".repeat(64), "b".repeat(64));
  expect([/^[\r\n -~]*$/.test(text), /[^\r]\n/.test(text), text.endsWith("\r\n")]).toEqual([true, false, true]);
});

describe.runIf(process.platform === "win32")("the start file on Windows", { timeout: 60_000 }, () => {
  function installed(name: string, option?: string) {
    const top = realpathSync.native(mkdtempSync(join(tmpdir(), "zs-"))), base = join(top, name, ".local-zeros-alpha"), dir = join(base, "install"), start = join(dir, "zeros"), node = join(dir, "node.exe"), program = join(dir, "zeros.cjs");
    onTestFinished(() => rmSync(top, { recursive: true, force: true, maxRetries: 5 }));
    mkdirSync(dir, { recursive: true });
    copyFileSync(process.execPath, node);
    writeFileSync(program, PROGRAM);
    writeFileSync(`${start}.cmd`, windowsLauncher(sha(node), sha(program)));
    const env: NodeJS.ProcessEnv = { ...process.env, NODE_OPTIONS: option };
    if (!option) delete env.NODE_OPTIONS;
    const said = ({ stdout, stderr }: { stdout: string; stderr: string }) => (stdout + stderr).trim().split(/\s*\r?\n/).sort();
    return { base, dir, program, ways: {
      powershell: (...args: string[]) => said(spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Restricted", "-Command", `& '${start}' ${args.map(arg => `'${arg}'`).join(" ")}; "code $LASTEXITCODE $env:NODE_OPTIONS"`], { encoding: "utf8", env })),
      cmd: (...args: string[]) => said(spawnSync("cmd.exe", ["/d", "/v:on", "/s", "/c", `""${start}" ${args.map(arg => `"${arg}"`).join(" ")} & echo code !errorlevel! !NODE_OPTIONS!"`], { encoding: "utf8", env, windowsVerbatimArguments: true })),
    } };
  }
  // Whoever has a variable that changes Node keeps it, and Zeros starts without it.
  describe.each([["plain", undefined], ["plain", "--no-warnings"], ["a b & c", undefined], ["a b & c", "--no-warnings"], ["Łukasz 測試", undefined]])("in %s, with %s", (name, option) => {
    const end = (code: number) => option ? `code ${code} ${option}` : expect.stringMatching(new RegExp(`^code ${code}( !NODE_OPTIONS!)?$`));
    it.each(["powershell", "cmd"] as const)("hands on what was typed and its exit code, from %s", way => {
      const { dir, ways, program } = installed(name, option);
      expect(ways[way]("x y&z", "3", "100%")).toEqual(['["x y&z","3","100%"]none', end(3)]);
      expect(ways[way]("exchange", "3")).toEqual(['["exchange","3"]none', end(3)]);
      writeFileSync(join(dir, "zeros.cmd"), windowsLauncher(sha(join(dir, "node.exe")), sha(program)));
      writeFileSync(program, PROGRAM + " ");
      expect(ways[way]("x", "0")).toEqual(["Cannot verify the Zeros launcher.", end(1)]);
    });
    it.each(["powershell", "cmd"] as const)("waits with that until nothing runs from its Node any more, from %s", way => {
      const { base, ways } = installed(name, option);
      expect([ways[way]("uninstall", "0", "slowly"), existsSync(base)]).toEqual([[end(0)], false]);
    });
    it.each(["powershell", "cmd"] as const)("removes its Node, itself and the empty folders after uninstall, and nothing beside them, from %s", way => {
      const alone = installed(name, option), beside = installed(name, option);
      expect([alone.ways[way]("uninstall"), existsSync(alone.base), existsSync(join(alone.base, ".."))]).toEqual([[end(0)], false, true]);
      mkdirSync(join(beside.base, "profile"));
      expect([beside.ways[way]("uninstall"), existsSync(beside.dir), existsSync(join(beside.base, "profile"))]).toEqual([[end(0)], false, true]);
    });
  });
  it("takes the old and the new fingerprint of a file, for the time in which it is being exchanged", () => {
    const { dir, ways } = installed("plain"), start = join(dir, "zeros.cmd"), one = readFileSync(start, "utf8");
    const two = one.replaceAll(/ ([a-f0-9]{64}) \1 \|\|/g, (_, hash: string) => ` ${"0".repeat(64)} ${hash} ||`);
    expect([two === one, two.length]).toEqual([false, one.length]);
    writeFileSync(start, two);
    expect(ways.powershell("x", "0")[0]).toBe('["x","0"]none');
  });
  it.each(["cmd", "powershell"] as const)("recovers once from the waiting runtime before a command from %s", way => {
    const { dir, program, ways } = installed("a b & c", "--no-warnings");
    const start = join(dir, "zeros.cmd"), node = join(dir, "node.exe");
    const worker = join(dir, waitingFile("worker-node")), manager = join(dir, waitingFile("worker-program"));
    const before = { node: sha(node), program: sha(program) };
    copyFileSync(process.execPath, worker);
    const contents = `
      if (process.argv[2] === "--finish") {
        const fs = require("node:fs"), path = require("node:path");
        if (process.env.NODE_OPTIONS || process.execPath.endsWith("node.exe")) process.exit(2);
        fs.copyFileSync(__filename, path.join(__dirname, "zeros.cjs"));
        fs.renameSync(path.join(__dirname, "final"), path.join(__dirname, "zeros.cmd"));
        process.exit(0);
      }
      ${PROGRAM}`;
    writeFileSync(manager, contents);
    const after = { node: sha(worker), program: sha(manager) };
    writeFileSync(join(dir, "final"), windowsLauncher(after.node, after.program));
    writeFileSync(start, transitionFile("win32", before, after, 8));
    // Nothing runs from a copy that isn't the checked one, and the command still does.
    writeFileSync(manager, contents + " ");
    expect(ways[way]("x y&z", "3", "100%")).toEqual(['["x y&z","3","100%"]none', "code 3 --no-warnings"]);
    expect(existsSync(join(dir, "final"))).toBe(true);
    writeFileSync(manager, contents);
    expect(ways[way]("x y&z", "4", "100%")).toEqual(['["x y&z","4","100%"]none', "code 4 --no-warnings"]);
    expect([existsSync(join(dir, "final")), sha(program)]).toEqual([false, after.program]);
    expect(ways[way]("x", "5")).toEqual(['["x","5"]none', "code 5 --no-warnings"]);
  });
  it("leaves what is piped into a command to that command while it recovers", () => {
    const { dir, program } = installed("a b & c"), start = join(dir, "zeros.cmd"), before = { node: sha(join(dir, "node.exe")), program: "" };
    writeFileSync(program, 'process.stdout.write(require("node:fs").readFileSync(0, "utf8"));');
    before.program = sha(program);
    copyFileSync(process.execPath, join(dir, waitingFile("worker-node")));
    const manager = join(dir, waitingFile("worker-program"));
    writeFileSync(manager, 'require("node:fs").writeFileSync(__dirname + "\\\\finished", require("node:fs").readFileSync(0));');
    writeFileSync(start, transitionFile("win32", before, { node: before.node, program: sha(manager) }, 8));
    const run = spawnSync("cmd.exe", ["/d", "/s", "/c", `""${start}" x"`], { encoding: "utf8", input: "piped", windowsVerbatimArguments: true });
    expect([run.stdout, run.status, readFileSync(join(dir, "finished"), "utf8")]).toEqual(["piped", 0, ""]);
  });
});
