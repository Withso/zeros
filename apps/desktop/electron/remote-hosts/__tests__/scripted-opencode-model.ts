// The loopback model OpenCode runs against in installed journeys: it asks for
// one shell command that needs approval, then finishes.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { windowsProviderEnvironment } from "../../../src/engine/host/windows-provider-env";

export const offlineOpenCode = {
  OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  NO_PROXY: "127.0.0.1",
};
export const MODEL_STEPS = ["deny", "cancel", "allow", "revoke"] as const;
export type ModelStep = typeof MODEL_STEPS[number];
export const promptFor = (step: ModelStep) => `Run local check ${step}`;
export const EDITED = "README.md";

interface Scripted { command: string; lines: number; says?: string; tool?: { name: string; arguments: object }; onTool?(content: unknown): void }

/** Serves the model and gives the OpenCode of this home its configuration and synthetic credential. */
export async function scriptedOpenCodeModel({ folder, profile, executable }: { folder: string; profile: string; executable: string },
  /** In the order asked, or by the newest message: then no step can use up another's answer. */
  commands?: Scripted[] | ((message: string) => Scripted)) {
  const windows = process.platform === "win32";
  const marker = randomUUID();
  const seen = {
    /** Per command asked for: the steps whose prompts the model was given by then. */
    context: [] as string[][],
    modelSelected: true, accountSelected: true,
    /** The model each agent request must name; titles always use the small model. */
    expectedModel: "qwenlocal",
  };
  const commandFor = (n: number) => windows
    ? `cmd.exe /d /c ">${EDITED} echo ${marker}-${n}"`
    : `printf %s ${marker}-${n} > ${EDITED}`;
  const resultOf = (n: number) => `${marker}-${n}${windows ? "\r\n" : ""}`;
  let lines = 0;
  let onTool: ((content: unknown) => void) | undefined;
  const model = createServer(async (req, res) => {
    if (!req.url?.endsWith("/chat/completions")) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { model?: string; tools?: unknown[]; messages: Array<{ role: string; content?: unknown }> };
    seen.modelSelected &&= body.model === (body.tools?.length ? seen.expectedModel : "qwenlocal");
    seen.accountSelected &&= req.headers.authorization === "Bearer local-only";
    const send = (delta: object, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "qwenlocal",
        choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const stream = async () => {
      for (let n = 0; n < lines; n++) {
        send({ role: "assistant", content: "line-" + n + " " + ".".repeat(128) + "\n" });
        if (n % 8 === 7) await new Promise(resolve => setTimeout(resolve, 30));
      }
      lines = 0;
    };
    if (body.tools?.length && body.messages.at(-1)?.role !== "tool") {
      const messages = JSON.stringify(body.messages.filter(message => message.role === "user"));
      seen.context.push(MODEL_STEPS.filter(step => messages.includes(promptFor(step))));
      const scripted = typeof commands === "function" ? commands(JSON.stringify(body.messages.filter(message => message.role === "user").at(-1)?.content)) : commands?.shift();
      const command = commands ? scripted?.command : commandFor(seen.context.length);
      lines = scripted?.lines ?? 0;
      onTool = scripted?.onTool;
      if (!command && !scripted?.tool) {
        if (scripted?.says) { send({ role: "assistant", content: scripted.says }); send({}, "stop"); }
        if (lines) { await stream(); send({}, "stop"); }
        return void res.end('data: [DONE]\n\n');
      }
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${seen.context.length}`, type: "function",
        function: scripted?.tool ? { name: scripted.tool.name, arguments: JSON.stringify(scripted.tool.arguments) }
          : { name: "shell", arguments: JSON.stringify({ command, description: "Write local proof" }) } }] });
      send({}, "tool_calls");
    } else {
      if (body.tools?.length && body.messages.at(-1)?.role === "tool") {
        onTool?.(body.messages.at(-1)?.content);
        onTool = undefined;
      }
      if (lines && body.tools?.length) await stream();
      send({ role: "assistant", content: body.tools?.length ? "Finished" : "Title" });
      send({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  const close = () => {
    model.close();
    model.closeAllConnections();
    const plugins = join(profile, "data", "agent-runtimes", "opencode", "permission-defaults");
    if (existsSync(plugins)) {
      for (const entry of readdirSync(plugins, { withFileTypes: true })) {
        if (entry.isDirectory() && /^[0-9a-f]{64}$/.test(entry.name)) chmodSync(join(plugins, entry.name), 0o700);
      }
    }
  };
  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const address = model.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback model port");
    const config = join(folder, ".config", "opencode");
    mkdirSync(config, { recursive: true, mode: 0o700 });
    const id = "localtest/qwenlocal";
    writeFileSync(join(config, "opencode.json"), JSON.stringify({
      enabled_providers: ["localtest"], model: id, small_model: id, share: "disabled", autoupdate: false,
      provider: { localtest: { npm: "@ai-sdk/openai-compatible", name: "Local Test",
        options: { baseURL: `http://127.0.0.1:${address.port}/v1` },
        models: { qwenlocal: { name: "Local Qwen" }, qwenalt: { name: "Local Qwen Alt" } } } },
    }), { flag: "wx", mode: 0o600 });
    const paths = windows ? windowsProviderEnvironment(folder, folder, process.env.SystemRoot) : { PATH: "/usr/bin:/bin" };
    if (!paths) throw new Error("Missing private provider environment");
    execFileSync(executable, ["auth", "import", "--standalone"], {
      cwd: folder, env: { ...paths, HOME: folder, CLAUDE_CONFIG_DIR: join(folder, ".claude"), ...offlineOpenCode },
      timeout: 15_000, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
      input: JSON.stringify([{ integrationID: "localtest", id: "local-fixture", label: "test", active: true, value: { type: "key", key: "local-only" } }]),
    });
  } catch (error) {
    close();
    throw error;
  }
  return { seen, commandFor, resultOf, close };
}
