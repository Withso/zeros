// Two agents that answer as Claude Code's and Codex's own sign-in do, for a computer whose home is made up.
// Nothing reaches their makers, and what they accept is made up for each run.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const VERSIONS = { claude: "2.1.353", codex: "0.179.0" };
export const AGENT_LINES = { claude: (state: string) => `${state} · ${VERSIONS.claude}`, codex: (state: string) => `${state} · ${VERSIONS.codex}` };

/** `slow`: the first check after its sign-in takes that long, as a real one can. */
const claude = (code: string, slow: number) => String.raw`const fs = require("node:fs"), path = require("node:path"), at = name => path.join(process.env.HOME, name), args = process.argv.slice(2).join(" ");
if (args === "--version") console.log("${VERSIONS.claude} (Claude Code)");
else if (args.startsWith("auth status")) {
  const fresh = fs.existsSync(at(".claude-fresh")), loggedIn = fs.existsSync(at(".claude-signed-in"));
  fs.rmSync(at(".claude-fresh"), { force: true });
  setTimeout(() => { console.log(JSON.stringify({ loggedIn })); process.exitCode = loggedIn ? 0 : 1; }, fresh ? ${slow} : 0);
} else if (args.startsWith("auth login")) {
  process.stdout.write("Browser didn't open? Use the link below to sign in:\r\n\r\nhttps://claude.example.invalid/oauth\r\n\r\nPaste code here if prompted > ");
  process.stdin.setEncoding("utf8").on("data", text => {
    if (text.trim() !== "${code}") process.exit(1);
    for (const name of [".claude-fresh", ".claude-signed-in"]) fs.writeFileSync(at(name), "");
    console.log("\r\nLogin successful.");
    process.exit(0);
  });
} else process.exitCode = 1;
`;
const codex = String.raw`const fs = require("node:fs"), path = require("node:path"), at = name => path.join(process.env.HOME, name), args = process.argv.slice(2).join(" ");
const send = message => process.stdout.write(JSON.stringify(message) + "\n"), note = event => fs.appendFileSync(at("codex-events"), event + "\n");
const loginId = "11111111-2222-4333-8444-555555555555";
if (args === "--version") console.log("codex-cli ${VERSIONS.codex}");
else if (args === "login status") { const on = fs.existsSync(at(".codex-signed-in")); console.error(on ? "Logged in using ChatGPT" : "Not logged in"); process.exitCode = on ? 0 : 1; }
else if (args.startsWith("app-server")) require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "account/login/cancel") { note("cancel"); send({ id, result: { status: "canceled" } }); }
  if (method !== "account/login/start") return;
  note("start");
  send({ id, result: { type: "chatgptDeviceCode", loginId, verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-1234" } });
  setInterval(() => {
    if (!fs.existsSync(at("codex-approve"))) return;
    fs.rmSync(at("codex-approve"));
    fs.writeFileSync(at(".codex-signed-in"), "");
    send({ method: "account/login/completed", params: { loginId, success: true, error: null } });
  }, 50);
});
else process.exitCode = 1;
`;

/** `scripts`: a folder whose path has neither a space nor a quote. */
export function installScriptedLogins({ home, scripts, typed, slow = 0 }: { home: string; scripts: string; typed: string; slow?: number }) {
  const bin = join(home, ".local", "bin"), at = (name: string) => join(home, name);
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  for (const [name, source] of [["claude", claude(typed, slow)], ["codex", codex]] as const) {
    const file = join(scripts, `${name}.cjs`);
    writeFileSync(file, source, { mode: 0o600 });
    writeFileSync(join(bin, name), `#!/bin/sh\nexec '${process.execPath}' '${file}' "$@"\n`, { mode: 0o700 });
  }
  return {
    claudeSignedIn: () => existsSync(at(".claude-signed-in")),
    approveCodex: () => writeFileSync(at("codex-approve"), ""),
    /** `start` and `cancel`, in order. */
    codexEvents: () => existsSync(at("codex-events")) ? readFileSync(at("codex-events"), "utf8").trim().split("\n") : [],
    /** The agents its owner turned off. */
    forbidden: () => existsSync(at(".zeros-host/agent-rules.json")) ? (JSON.parse(readFileSync(at(".zeros-host/agent-rules.json"), "utf8")) as { forbidden: string[] }).forbidden : [],
    remove: () => { for (const name of ["claude", "codex"]) rmSync(join(scripts, `${name}.cjs`), { force: true }); },
  };
}
