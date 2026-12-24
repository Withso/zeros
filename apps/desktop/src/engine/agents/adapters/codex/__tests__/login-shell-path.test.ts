import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  closeGitCredentialBrokerForTesting, prepareGitCredentialShellEnvironment, setAgentGitCredentials, setGitCredentialSourceForTesting, withoutAgentGitCredentialBroker,
} from "../../../../git/credential-broker";
import { bootCodexAppServerRuntime } from "../app-server";

const FILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];
const SHOW = 'echo "git $(command -v git)"; echo "files ${FROM_zshenv-no} ${FROM_zprofile-no} ${FROM_zshrc-no} ${FROM_zlogin-no}"';
const roots: string[] = [];
afterEach(async () => {
  setGitCredentialSourceForTesting(null);
  setAgentGitCredentials("zeros");
  await closeGitCredentialBrokerForTesting();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The real Codex with a stand-in for its model that asks for one command. Codex takes the shell from the account, so
 * this needs an account with zsh, as Macs have it. */
async function commandInCodex(root: string, env: Record<string, string>): Promise<string> {
  let output = "";
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += chunk; }).on("end", () => {
      if (request.method !== "POST") { response.writeHead(404).end(); return; }
      const asked = JSON.parse(body) as { input?: { type?: string; output?: string | { text?: string }[] }[] };
      const done = asked.input?.find(item => item.type === "custom_tool_call_output");
      if (done) output = typeof done.output === "string" ? done.output : (done.output ?? []).map(part => part.text ?? "").join("\n");
      const item = done
        ? { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok", annotations: [] }] }
        : { type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "exec", namespace: "functions", status: "completed", input: `const r = await tools.exec_command({ cmd: ${JSON.stringify(SHOW)} }); text(r.output);` };
      const answer = { id: "resp_1", object: "response", status: "completed", output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const [type, data] of [["response.created", { response: { ...answer, status: "in_progress", output: [] } }], ["response.output_item.added", { output_index: 0, item }],
        ["response.output_item.done", { output_index: 0, item }], ["response.completed", { response: answer }]] as const)
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const runtime = await bootCodexAppServerRuntime({ cwd: path.join(root, "work"), env, clientInfo: { name: "Zeros-test", version: "0.0.1" },
    configArgs: ["-c", 'model_provider="local"', "-c", `model_providers.local={name="local",base_url="${url}",wire_api="responses",env_key="MADE_UP",requires_openai_auth=false,supports_websockets=false}`] });
  try {
    const { threadId } = await runtime.startThread({ cwd: path.join(root, "work"), model: "gpt-5.6-luna", approvalPolicy: "never", sandbox: "read-only" });
    await runtime.runTurn({ threadId, input: [{ type: "text", text: "check", text_elements: [] }] });
  } finally {
    await runtime.dispose();
    server.close();
  }
  return output;
}

describe.skipIf(!/\/zsh$/.test(userInfo().shell ?? "") || process.env.CODEX_TEST === "0")("Codex's own commands in a zsh login shell", () => {
  it.each(["zeros", "own"] as const)("finds the person's variables and the right git with %s", async mode => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-codex-shell-")));
    roots.push(root);
    for (const folder of ["home", "codex", "work", "theirs"]) mkdirSync(path.join(root, folder));
    writeFileSync(path.join(root, "theirs", "git"), "#!/bin/sh\necho theirs\n", { mode: 0o755 });
    for (const name of FILES) writeFileSync(path.join(root, "home", name), `export FROM_${name.slice(1)}=yes\nexport PATH="${root}/theirs:$PATH"\n`);
    setGitCredentialSourceForTesting({ supports: () => true, getCredential: async () => null });
    const PATH = "/usr/bin:/bin:/usr/sbin:/sbin", shims = (await prepareGitCredentialShellEnvironment("folder:test", PATH))!.env;
    setAgentGitCredentials(mode);
    const output = await commandInCodex(root, withoutAgentGitCredentialBroker({ HOME: path.join(root, "home"), CODEX_HOME: path.join(root, "codex"), MADE_UP: "made-up", TMPDIR: tmpdir(), LANG: "C", ...shims }));
    expect(output).toContain("files yes yes yes yes");
    expect(output).toContain(`git ${mode === "zeros" ? path.dirname(shims.ZEROS_GIT_AUTH_HELPER!) : path.join(root, "theirs")}/git\n`);
  }, 60_000);
});
