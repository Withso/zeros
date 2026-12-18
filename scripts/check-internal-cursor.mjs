// Offline packaging check. Agent.create loads SDK chunks that a plain require misses.
// Never send a prompt, use a provider login, or contact a server.
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";

if (process.argv[2] !== "--child") {
  const home = mkdtempSync(join(tmpdir(), "cursor-package-"));
  try {
    const child = spawnSync(process.execPath, ["--no-global-search-paths", fileURLToPath(import.meta.url),
      "--child", resolve(process.argv[2], "cursor.cjs")], {
      cwd: home, timeout: 15_000, env: { HOME: home, TMPDIR: home, USERPROFILE: home, TEMP: home, TMP: home,
        ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }) },
      stdio: "ignore",
    });
    if (child.status !== 0) throw new Error("The packaged Cursor runtime failed to load.");
    console.log("Cursor SDK loaded to its network boundary offline.");
  } finally { rmSync(home, { recursive: true, force: true }); }
} else {
  const offline = new Error("Network disabled");
  const deny = () => { throw offline; };
  net.Socket.prototype.connect = deny;
  globalThis.fetch = deny;
  const { Agent } = createRequire(import.meta.url)(process.argv[3]);
  const agent = await Agent.create({
    apiKey: "synthetic-offline-only", model: { id: "default" }, tools: ["mcp"], agents: {}, mcpServers: {},
    local: {
      cwd: process.cwd(), dirs: [], enableAgentRetries: false, settingSources: [], loadParentRules: false,
      autoReview: false, customTools: { workspace_command: {
        description: "Offline test", inputSchema: { type: "object", properties: {} }, execute: deny,
      } },
    },
  }).catch(error => {
    // Some SDK versions load the model catalog during creation. Only our
    // exact denial counts as reaching that boundary with network disabled.
    if (error !== offline && error?.cause !== offline) throw error;
  });
  agent?.close();
}
