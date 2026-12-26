import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { startFile } from "../internal-release/standalone.mjs";
import { digest, inventory } from "../internal-release/sign.mjs";
import { accepted, again, appleAccount, identityIn, programsIn, renewed } from "../packages/sign-mac.mjs";

const program = (text: string) => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from(text)]);
function build() {
  const root = mkdtempSync(join(tmpdir(), "zsm-")), dir = join(root, "files");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir);
  const hash = (name: string) => digest(readFileSync(join(dir, name)));
  for (const [name, data] of Object.entries({ node: program("node"), "manager.cjs": "manager", "pty.node": program("pty"), "spawn-helper": program("helper"), "sqlite.node": program("sqlite"), "host.cjs": "console.log('host')", "LICENSES.txt": "", "zeros.cjs": "" })) writeFileSync(join(dir, name), data);
  writeFileSync(join(dir, "zeros"), startFile(process.platform, hash("node"), hash("manager.cjs")), { mode: 0o700 });
  const names = ["LICENSES.txt", "host.cjs", "manager.cjs", "node", "pty.node", "spawn-helper", "sqlite.node", "zeros", "zeros.cjs"];
  writeFileSync(join(root, "facts.json"), JSON.stringify({ platform: process.platform, arch: process.arch, files: ["LICENSES.txt", "host.cjs", "pty.node", "spawn-helper", "sqlite.node", "zeros.cjs"], inventory: inventory(dir, names) }));
  return { root, dir, names, hash, facts: () => JSON.parse(readFileSync(join(root, "facts.json"), "utf8")) };
}

it("signs exactly the four that a Mac starts or loads, and stops where there is another one, one less or one of another kind", () => {
  const { dir } = build(), four = ["node", "pty.node", "spawn-helper", "sqlite.node"];
  expect(programsIn(dir)).toEqual(four);
  // For two processors at once.
  writeFileSync(join(dir, "sqlite.node"), Buffer.from("cafebabe00000002", "hex"));
  expect(programsIn(dir)).toEqual(four);
  writeFileSync(join(dir, "extra"), Buffer.from("cafebabe00000002", "hex"));
  expect(() => programsIn(dir)).toThrow("The programs for the Mac are extra, node,");
  rmSync(join(dir, "extra"));
  writeFileSync(join(dir, "pty.node"), "text");
  expect(() => programsIn(dir)).toThrow("Expected node, pty.node,");
});

it("takes our own identity, whatever else the certificate's file holds", () => {
  const line = (n: number, name: string) => `  ${n}) ${String(n).repeat(40)} "${name}"\n`;
  expect(identityIn(line(1, "Apple Development: Somebody (ZYXWV98765)") + line(2, "Developer ID Installer: Ours (OPC) Limited (ABCDE12345)") + line(3, "Developer ID Application: Ours (OPC) Limited (ABCDE12345)") + "     3 valid identities found\n"))
    .toEqual({ identity: "3".repeat(40), team: "ABCDE12345" });
  expect(() => identityIn(line(1, "Developer ID Installer: Ours (ABCDE12345)"))).toThrow("no Developer ID Application");
});

it("asks for the time stamp three times", () => {
  const waited: number[] = [];
  let left = 2;
  expect(again(() => { if (left--) throw Error("away"); return "stamped"; }, ms => waited.push(ms))).toBe("stamped");
  expect(waited).toEqual([15_000, 60_000]);
  expect(() => again(() => { throw Error("away"); }, () => {})).toThrow("away");
});

it("has everything that knows a file by its fingerprint know the signed one", () => {
  const b = build(), before = b.facts(), start = () => { const { status, stdout, stderr } = spawnSync(process.execPath, [join(b.dir, "zeros.cjs")], { encoding: "utf8" }); return [status, stdout || /Error: .*/.exec(stderr)?.[0]]; };
  for (const name of ["node", "sqlite.node"]) writeFileSync(join(b.dir, name), program(`${name}, signed`));
  renewed(b.root);
  expect(readFileSync(join(b.dir, "zeros"), "utf8")).toBe(startFile(process.platform, b.hash("node"), b.hash("manager.cjs")));
  expect(b.facts()).toEqual({ ...before, inventory: inventory(b.dir, b.names) });
  // An installed host has its own Node 24, these tests may not.
  const own = join(b.dir, "zeros.cjs"), text = readFileSync(own, "utf8"), needs = '!== "24"';
  expect(text).toContain(needs);
  writeFileSync(own, text.replace(needs, `!== "${process.versions.node.split(".")[0]}"`));
  expect(start()).toEqual([0, "host\n"]);
  writeFileSync(join(b.dir, "sqlite.node"), program("another"));
  expect(start()).toEqual([1, "Error: Incompatible platform or damaged host"]);
});

it("takes no file that the build didn't make", () => {
  const b = build();
  writeFileSync(join(b.dir, "other"), "");
  expect(() => renewed(b.root)).toThrow("other files");
});

it("leaves out the rights by which another program could get into it", () => {
  const rights = [...readFileSync("scripts/packages/mac-entitlements.plist", "utf8").matchAll(/<key>([^<]+)<\/key>\s*<true\/>/g)].map(([, name]) => name);
  expect(rights).toEqual(["com.apple.security.cs.allow-jit", "com.apple.security.cs.allow-unsigned-executable-memory", "com.apple.security.cs.disable-library-validation"]);
});

it("believes Apple's check only where it says so at its end", () => {
  const said = (status: string) => `Successfully uploaded file\r\n  id: 1\r\nCurrent status: In Progress...\r\nProcessing complete\r\n  id: 1\r\n  status: ${status}\r\n`;
  expect([said("Accepted"), said("Invalid"), "Error: HTTP status code: 401. Invalid credentials.\r\n", said("Accepted").split("Processing")[0]!].map(accepted)).toEqual([true, false, false, false]);
});

it("lets no Production package out without Apple's account, and sends none of Alpha's there", () => {
  const env = { APPLE_ID: "one@example.com", APPLE_APP_SPECIFIC_PASSWORD: "x" };
  expect([appleAccount("production", env), appleAccount("alpha", env)]).toEqual([{ id: "one@example.com", password: "x" }, null]);
  for (const missing of Object.keys(env)) expect(() => appleAccount("production", { ...env, [missing]: "" })).toThrow("The account for Apple's check is missing");
});
