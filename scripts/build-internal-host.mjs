import { build } from "esbuild";
import { tmpdir } from "node:os";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { internalHostCursorFiles, internalHostRuntimeFile } from "./internal-host-runtimes.mjs";
import { builtPlace } from "./internal-release/place.mjs";
import { withoutClaudeLibrary } from "./packages/claude-library.mjs";
import { sqliteForArm64Linux } from "./packages/native.mjs";
import { windowsProgram } from "./internal-release/windows-program.mjs";

const require = createRequire(import.meta.url);
if (process.versions.node.split(".")[0] !== "24" || process.argv.length !== 3) {
  throw Error("Use Node 24 and pass a new output directory.");
}
const out = resolve(process.argv[2]);
const SQLite = require("better-sqlite3");
const compiled = sqliteForArm64Linux();
new SQLite(":memory:", compiled ? { nativeBinding: compiled } : {}).close();
const binding = compiled ?? Object.keys(require.cache).find(file => file.endsWith(".node") && file.includes("better-sqlite3"));
if (!binding) throw Error("Missing native SQLite library");
const native = readFileSync(binding);
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const assets = { "sqlite.node": native };
if (process.platform === "win32") {
  assets["terminal.exe"] = windowsProgram("windows-terminal.cs", "terminal.exe");
} else {
  require("node-pty");
  const pty = Object.keys(require.cache).find(file => file.endsWith("pty.node") && file.includes("node-pty"));
  if (!pty) throw Error("Missing native PTY library");
  assets["pty.node"] = readFileSync(pty);
  if (process.platform === "darwin") assets["spawn-helper"] = readFileSync(join(dirname(pty), "spawn-helper"));
}
const codex = process.env.ZEROS_INTERNAL_CODEX === "1";
if (codex) {
  if (process.platform !== "darwin" && process.platform !== "linux") throw Error("Unsupported command platform");
  const sdk = createRequire(require.resolve("@openai/codex/package.json"));
  const pkg = dirname(sdk.resolve(`@openai/codex-${process.platform}-${process.arch}/package.json`));
  const triple = (process.arch === "arm64" ? "aarch64" : "x86_64") +
    (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
  assets[internalHostRuntimeFile("codex")] = readFileSync(join(pkg, "vendor", triple, "bin", "codex"));
}
const claude = process.env.ZEROS_INTERNAL_CLAUDE === "1";
if (claude) {
  if (process.platform === "win32") throw Error("Agent commands require an isolated shell.");
  const sdk = createRequire(require.resolve("@anthropic-ai/claude-agent-sdk"));
  assets[internalHostRuntimeFile("claude")] = readFileSync(sdk.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/claude`));
}
const cursor = process.env.ZEROS_INTERNAL_CURSOR === "1";
const cursorFiles = internalHostCursorFiles();
// Each Cursor session runs an SDK in this script, which imports only Node built-ins and that SDK. In every package: a host can also install the SDK.
assets[cursorFiles.script] = readFileSync("apps/desktop/src/engine/agents/adapters/cursor-sdk/host/cursor-host.cjs");
if (cursor) {
  // The SDK uses relative requires for numbered chunks. Stage only its
  // runtime files so esbuild's require glob cannot include declarations.
  const source = require.resolve("@cursor/sdk");
  const runtime = mkdtempSync(join(tmpdir(), "cursor-build-"));
  try {
    for (const name of readdirSync(dirname(source))) {
      if (/^[0-9]+\.js$/.test(name)) writeFileSync(join(runtime, name), readFileSync(join(dirname(source), name)), { flag: "wx" });
    }
    const result = await build({
      stdin: { contents: readFileSync(source, "utf8"), resolveDir: runtime },
      nodePaths: [resolve("node_modules")], platform: "node", format: "cjs", target: "node24",
      bundle: true, write: false, minify: true, external: ["bun:sqlite"],
    });
    assets["cursor.cjs"] = result.outputFiles[0].contents;
  } finally { rmSync(runtime, { recursive: true, force: true }); }
  // The SDK's own platform helpers: its ripgrep and, where Cursor ships one, its sandbox.
  const bin = join(dirname(createRequire(source).resolve(`@cursor/sdk-${process.platform}-${process.arch}/package.json`)), "bin");
  const exe = name => process.platform === "win32" ? `${name}.exe` : name;
  assets[cursorFiles.ripgrep] = readFileSync(join(bin, exe("rg")));
  if (existsSync(join(bin, exe("cursorsandbox")))) assets[cursorFiles.sandbox] = readFileSync(join(bin, exe("cursorsandbox")));
}
const built = await build({
  entryPoints: ["apps/desktop/src/internal-host-entry.ts"], platform: "node", target: "node24", bundle: true,
  write: false, format: "cjs", minify: true, metafile: true,
  // jsonc-parser's main entry is a UMD build whose internal requires the bundler can't follow, so use its ESM entry.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  external: ["bun:sqlite", "@cursor/sdk"],
  define: { "import.meta.url": "entryUrl", __ZEROS_HOST_PACKAGE__: "true", __ZEROS_BUILD_NAME__: JSON.stringify(process.env.ZEROS_BUILD_NAME ?? ""), __ZEROS_GITHUB_PROGRAM__: JSON.stringify(readFileSync("apps/desktop/src/engine/host/github-program.cjs", "utf8")), __ZEROS_CLI_PLACE__: JSON.stringify(builtPlace()), __ZEROS_CLAUDE_FROM_NPM__: String(!!builtPlace()), __ZEROS_INTERNAL_CURSOR__: String(cursor), __ZEROS_INTERNAL_CURSOR_SANDBOX__: String(cursorFiles.sandbox in assets), __ZEROS_INTERNAL_CLAUDE__: String(claude), __ZEROS_INTERNAL_CODEX__: String(codex) },
  banner: { js: 'const entryUrl = require("node:url").pathToFileURL(__filename).href;' },
  plugins: [...(builtPlace() ? [withoutClaudeLibrary] : []), {
    name: "packaged-sqlite",
    setup(b) {
      if (process.platform !== "win32") {
        // The default PTY loader also searches the parent of the install directory.
        b.onLoad({ filter: /node-pty[\\/]lib[\\/]utils\.js$/ }, () => ({ contents: `
          exports.assign = Object.assign;
          exports.loadNativeModule = name => {
            if (name !== "pty") throw Error("Unsupported terminal backend");
            return {dir: __dirname, module: require(require("node:path").join(__dirname, "pty.node"))};
          };
        ` }));
      }
      b.onLoad({ filter: /better-sqlite3[\\/]lib[\\/]binding\.js$/ }, () => ({ contents: `
        const file = require("node:path").join(__dirname, "sqlite.node");
        exports.getBinding = () => require(file);
      ` }));
    },
  }],
});
const inputs = Object.keys(built.metafile.inputs);
// For a public package: what is in here, with the two libraries that lie beside the bundle (scripts/packages/build.mjs).
if (process.env.ZEROS_BUNDLE_INPUTS) writeFileSync(process.env.ZEROS_BUNDLE_INPUTS, JSON.stringify([...inputs, relative(".", binding), relative(".", require.resolve("node-pty"))]), { flag: "wx" });
if (inputs.some(file => /\/__tests__\/|\/remote-hosts\/driver\//.test(file))) throw Error("Unexpected test module");
const runtimeFiles = ["claude", "codex"].map(name => internalHostRuntimeFile(name));
const executables = [...runtimeFiles, cursorFiles.ripgrep, cursorFiles.sandbox];
const app = built.outputFiles[0].contents;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
assets["host.cjs"] = app;
// Every agent session's provider process starts under this supervisor; it imports only Node built-ins.
assets["host-process-supervisor.mjs"] = readFileSync("apps/desktop/src/engine/agents/containment/host-process-supervisor.mjs");
const message = JSON.stringify(["zeros.internal.host.v1", process.platform, process.arch, ...Object.values(assets).map(sha)]);
const signature = sign(null, Buffer.from(message), privateKey).toString("base64");
const launcher = `#!/usr/bin/env node
const {join} = require("node:path");
const {createHash, verify, createPublicKey} = require("node:crypto");
const {lstatSync, readFileSync} = require("node:fs");
function digest(name) {
  const file = join(__dirname, name);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) throw Error("Missing host file " + name);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > (${JSON.stringify(runtimeFiles)}.includes(name) ? 512 : 128) * 1024 * 1024) throw Error("Invalid host file");
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
const key = createPublicKey({format:"der",type:"spki",key: Buffer.from("${publicKey.export({ format: "der", type: "spki" }).toString("base64")}","base64")});
const manifest = JSON.stringify(["zeros.internal.host.v1",process.platform,process.arch,...${JSON.stringify(Object.keys(assets))}.map(digest)]);
if (process.versions.node.split(".")[0] !== "24" || !verify(null, Buffer.from(manifest), key, Buffer.from("${signature}", "base64")))
  throw Error("Incompatible platform or damaged host");
require("./host.cjs");
`;
mkdirSync(out, { mode: 0o700 });
for (const [name, bytes] of Object.entries({ ...assets, "zeros.cjs": launcher })) {
  writeFileSync(join(out, name), bytes, { flag: "wx", mode: name === "zeros.cjs" || executables.includes(name) || name === "spawn-helper" ? 0o700 : 0o600 });
}
console.log("Internal host launcher SHA-256", sha(launcher));
