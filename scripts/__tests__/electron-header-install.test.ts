import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);
const rebuild = createRequire(require.resolve("@electron/rebuild"));
const gyp = rebuild.resolve("node-gyp/bin/node-gyp.js");

it("installs downloaded headers in an empty node-gyp cache only after verifying the archive", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "zeros-header-install-"));
  const version = "22.18.0";
  const filename = `node-v${version}-headers.tar.gz`;
  let checksum = "";
  const headers = path.join(root, "headers");
  const header = "/* header fixture */\n";
  const server = createServer();
  try {
    await mkdir(headers);
    await writeFile(path.join(headers, "node.h"), header);
    const archive = execFileSync("tar", ["-czf", "-", "-C", root, "headers"]);
    server.on("request", (request, response) => {
      if (request.url === `/v${version}/${filename}`) response.end(archive);
      else if (request.url === `/v${version}/SHASUMS256.txt`) response.end(`${checksum}  ${filename}\n`);
      else response.writeHead(404).end();
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture port");
    const cache = path.join(root, "cache");
    const install = () => promisify(execFile)(process.execPath, [gyp, "install", version,
      "--devdir", cache, "--dist-url", `http://127.0.0.1:${address.port}`, "--noproxy", "127.0.0.1"]);
    checksum = "0".repeat(64);
    await expect(install()).rejects.toThrow("local checksum");
    await expect(readFile(path.join(cache, version, "node.h"))).rejects.toMatchObject({ code: "ENOENT" });
    checksum = createHash("sha256").update(archive).digest("hex");
    await install();
    expect(await readFile(path.join(cache, version, "node.h"), "utf8")).toBe(header);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
