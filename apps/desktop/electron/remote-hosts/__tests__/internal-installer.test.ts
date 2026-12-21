import { createHash, generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, onTestFinished } from "vitest";
import { hostApprovalCode } from "../../../src/engine/host/approval-args";
import { UpdateRefused, type PublishedVersion } from "../internal-service-update";

// Run the installer's CLI entry with a private argv and no real services or processes.
const code = ts.transpileModule(fs.readFileSync(new URL("../internal-installer.ts", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const load = createRequire(import.meta.url);

function update(fault: "before" | "rename" | "sync" | "record" | "stat" | "run-lock" | "install-lock" | "none") {
  const dir = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "zeros-publication-")));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "installation"), source = join(dir, "package"), target = join(root, "build-2");
  fs.mkdirSync(root);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  function release(dir: string, version: number) {
    fs.mkdirSync(dir);
    const files = ["zeros.cjs", "host.cjs", "sqlite.node", "pty.node"].map(name => {
      const data = Buffer.from(name);
      fs.writeFileSync(join(dir, name), data);
      return { name, bytes: data.length, digest: createHash("sha256").update(data).digest("hex") };
    });
    const payload = JSON.stringify(["zeros.internal.release.v1", "linux", process.arch, version, files]);
    const signature = sign(null, Buffer.from(payload), privateKey).toString("base64url");
    fs.writeFileSync(join(dir, "release.json"), JSON.stringify({ payload, signature }));
  }
  release(join(root, "build-1"), 1);
  release(source, 2);
  const rejected = join(root, "rejected-build");
  if (fault === "record") fs.writeFileSync(rejected, JSON.stringify({ version: 1, at: new Date().toISOString() }));
  const fail = () => { throw new Error("injected failure"); };
  const modules: Record<string, unknown> = {
    "node:fs": {
      ...fs,
      renameSync(from: string, to: string) {
        if (fault === "before") fail();
        fs.renameSync(from, to);
        if (fault === "rename") fail();
      },
      lstatSync(file: string, options: { bigint: true }) {
        if (file === target && fault === "stat") fail();
        return fs.lstatSync(file, options);
      },
      unlinkSync(file: string) {
        if (file === rejected && fault === "record") fail();
        fs.unlinkSync(file);
      },
    },
    "./controller-identity": { syncDirectory: (dir: string) => { if (dir === root && fault === "sync") fail(); } },
    "./host-install": { lockHostInstallation: () => ({ owned() {}, lock: { release() { if (fault === "install-lock") fail(); } } }) },
    "../../src/engine/host/approval-args": { hostApprovalCode },
    "../../src/engine/host/profile": { hostProfileLayout: (root: string) => ({ root }) },
    "../../src/engine/host/windows-profile": {},
    "../../src/engine/host/profile-lock": { acquireHostProfileLock: () => ({ release() { if (fault === "run-lock") fail(); } }) },
    "./internal-service-update": { UpdateRefused, serviceAwareUpdate: (_root: string, publish: () => PublishedVersion) => publish().version },
  };
  const launcher = join(root, "zeros.cjs");
  const cli = { argv: ["node", launcher, "update", source], versions: { node: "24" }, platform: "linux", arch: process.arch, exitCode: 0 };
  const output: string[] = [];
  runInNewContext(code, {
    __filename: launcher, __ZEROS_INTERNAL_ISSUER__: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    process: cli, exports: {}, Buffer, console: { log() {}, error: (line: string) => output.push(line) },
    require: (id: string) => modules[id] ?? load(id),
  });
  return { exit: cli.exitCode, published: fs.existsSync(target), output: output.join("\n") };
}

it.each(["rename", "sync", "record", "stat", "run-lock", "install-lock"] as const)("signals uncertain publication with exit 8 after failure at %s", fault => {
  expect(update(fault)).toMatchObject({ published: true, exit: 8, output: expect.stringMatching(/version 2/i) });
});

it("keeps ordinary failure before publication distinct from success", () => {
  expect(update("before")).toMatchObject({ published: false, exit: 1 });
  expect(update("none")).toMatchObject({ published: true, exit: 0 });
});
