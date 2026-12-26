import { type Api, CliError, createApi, EXIT } from "./api";
export { EXIT } from "./api";
import { readFile } from "node:fs/promises";
import { parseArgs, type ParseArgsConfig } from "node:util";

const MAX_MESSAGE_BYTES = 1024 * 1024;
export interface CliIo {
  env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
  stdin?(): Promise<string>;
  fetch?: typeof fetch;
  sleep?(ms: number): Promise<void>;
  now?(): number;
}

const usage = (message: string) => new CliError(EXIT.usage, message);

const HELP = `Usage: zeros cloud <command> [options]

  tools <operation> [--input JSON|-] [--request-id ID]
  tools catalog                        List shared operations. Pass --input '{"name":"session.create"}' for schemas
  me                                   Who the credential acts as
  models                               Agents, models and effort levels
  repo list                            Repositories you can create a workspace in
  workspace list [--state s] [--repository r] [--name text] [--include-archived]
  workspace create --repository r [--name n] [--branch b] [--base-branch b]
                   [--agent a --message text|--message-file path|-] [--model m]
                   [--effort e] [--message-id id] [--session-name n] [--idempotency-key k]
                   [--env KEY=VALUE] (repeatable)
  workspace get|status|archive|unarchive|sleep|wake|sessions [id]
  workspace rename [id] --name n
  session create --agent a (--message text | --message-file path|-) [--workspace id]
                 [--model m] [--effort e] [--name n] [--session-id id] [--message-id id]
  session get|status|cancel|archive|unarchive <id>
  session rename <id> --name n
  session messages <id> [--after message-id]
  session wait <id> [--timeout seconds] [--interval seconds]   Until idle or error
  message send --session id (--message text | --message-file path|-) [--message-id id]
  message get --session id <message-id>

Workspaces and sessions carry a link: quote it in a reply and Zeros shows the
workspace or chat by name.

Options for every command: --json (print the API object unchanged), --limit,
--offset, --debug (request lines without credentials). A workspace id defaults
to ZEROS_WORKSPACE_ID. The credential is ZEROS_API_KEY, else ZEROS_API_TOKEN.
Exit codes: 0 ok, 1 runtime, 2 usage, 3 authorization, 4 server.
`;

type Options = NonNullable<ParseArgsConfig["options"]>;
const common: Options = {
  json: { type: "boolean" }, debug: { type: "boolean" }, help: { type: "boolean", short: "h" },
  limit: { type: "string" }, offset: { type: "string" },
};
const text = (...names: string[]): Options => Object.fromEntries(names.map(name => [name, { type: "string" as const }]));
const flag = (...names: string[]): Options => Object.fromEntries(names.map(name => [name, { type: "boolean" as const }]));

interface Command {
  options?: Options;
  positionals?: number;
  run(context: Context): Promise<unknown>;
}
interface Context {
  values: Record<string, string | boolean | string[] | undefined>;
  positionals: string[];
  api: Api;
  io: CliIo;
}

function integer(value: Context["values"][string], name: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value) || Number(value) < min || Number(value) > max) throw usage(`--${name} must be a whole number from ${min} to ${max}.`);
  return Number(value);
}
function required(context: Context, name: string): string {
  const value = context.values[name];
  if (typeof value !== "string" || !value) throw usage(`--${name} is required.`);
  return value;
}
const optional = (context: Context, name: string) => typeof context.values[name] === "string" ? context.values[name] as string : undefined;
function workspaceId(context: Context): string {
  const id = context.positionals[0] ?? optional(context, "workspace") ?? context.io.env.ZEROS_WORKSPACE_ID;
  if (!id) throw usage("Name a workspace id, or run this inside a cloud workspace.");
  return id;
}
function positional(context: Context, what: string): string {
  const value = context.positionals[0];
  if (!value) throw usage(`Name the ${what} id.`);
  return value;
}
async function message(context: Context, needed: boolean): Promise<string | undefined> {
  const inline = optional(context, "message"), file = optional(context, "message-file");
  if (inline !== undefined && file !== undefined) throw usage("Use either --message or --message-file, not both.");
  let value = inline;
  if (file !== undefined) {
    if (file === "-") {
      if (!context.io.stdin) throw usage("Standard input is not available.");
      value = await context.io.stdin();
    } else {
      value = await readFile(file, "utf8").catch(() => { throw new CliError(EXIT.runtime, "The message file could not be read."); });
    }
  }
  if (value !== undefined && Buffer.byteLength(value) > MAX_MESSAGE_BYTES) throw usage("The message is larger than 1 MB.");
  if (needed && !value?.trim()) throw usage("--message or --message-file is required.");
  return value;
}
/** `--env NAME=value`, split at the first "="; the server applies the name rules. */
function environment(context: Context): Record<string, string> | undefined {
  const pairs = context.values.env;
  if (!Array.isArray(pairs) || !pairs.length) return undefined;
  const env: Record<string, string> = {};
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index < 1) throw usage("--env takes NAME=value.");
    const name = pair.slice(0, index);
    if (Object.hasOwn(env, name)) throw usage(`--env names ${name} more than once.`);
    env[name] = pair.slice(index + 1);
  }
  return env;
}
const defined = (values: Record<string, unknown>) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
const page = (context: Context, extra: Record<string, string | undefined> = {}) => defined({
  limit: integer(context.values.limit, "limit", 1, 100)?.toString(), offset: integer(context.values.offset, "offset", 0, Number.MAX_SAFE_INTEGER)?.toString(), ...extra,
}) as Record<string, string>;
const id = (value: string) => encodeURIComponent(value);

const lifecycle = (action: string): Command => ({ positionals: 1, options: text("workspace"),
  run: c => c.api.request("POST", `/workspaces/${id(workspaceId(c))}/${action}`) });

const commands: Record<string, Command> = {
  me: { run: c => c.api.request("GET", "/me") },
  models: { run: c => c.api.request("GET", "/models") },
  "repo list": { run: c => c.api.request("GET", "/repositories", { query: page(c) }) },
  "workspace list": { options: { ...text("state", "repository", "name"), ...flag("include-archived") }, run: c => c.api.request("GET", "/workspaces", {
    query: page(c, { state: optional(c, "state"), repository: optional(c, "repository"), name: optional(c, "name"), includeArchived: c.values["include-archived"] ? "true" : undefined }) }) },
  "workspace create": {
    options: { ...text("repository", "name", "branch", "base-branch", "agent", "model", "effort", "message", "message-file", "message-id", "session-name", "idempotency-key"),
      env: { type: "string", multiple: true } },
    run: async c => {
      const body = defined({ repository: required(c, "repository"), name: optional(c, "name"), branch: optional(c, "branch"), baseBranch: optional(c, "base-branch"),
        agent: optional(c, "agent"), model: optional(c, "model"), effort: optional(c, "effort"), message: await message(c, false),
        messageId: optional(c, "message-id"), sessionName: optional(c, "session-name"), env: environment(c) });
      if (body.message !== undefined && body.agent === undefined) throw usage("--agent is required with a first message.");
      const key = optional(c, "idempotency-key");
      return c.api.request("POST", "/workspaces", { body, headers: key ? { "Idempotency-Key": key } : {} });
    },
  },
  "workspace get": { positionals: 1, options: text("workspace"), run: c => c.api.request("GET", `/workspaces/${id(workspaceId(c))}`) },
  "workspace status": { positionals: 1, options: text("workspace"), run: c => c.api.request("GET", `/workspaces/${id(workspaceId(c))}/status`) },
  "workspace rename": { positionals: 1, options: text("workspace", "name"),
    run: c => c.api.request("POST", `/workspaces/${id(workspaceId(c))}/rename`, { body: { name: required(c, "name") } }) },
  "workspace archive": lifecycle("archive"),
  "workspace unarchive": lifecycle("unarchive"),
  "workspace sleep": lifecycle("sleep"),
  "workspace wake": lifecycle("wake"),
  "workspace sessions": { positionals: 1, options: { ...text("workspace"), ...flag("include-archived") },
    run: c => c.api.request("GET", `/workspaces/${id(workspaceId(c))}/sessions`, { query: page(c, { includeArchived: c.values["include-archived"] ? "true" : undefined }) }) },
  "session create": {
    options: text("workspace", "agent", "message", "message-file", "model", "effort", "name", "session-id", "message-id"),
    run: async c => c.api.request("POST", "/sessions", { body: defined({
      workspaceId: optional(c, "workspace") ?? c.io.env.ZEROS_WORKSPACE_ID ?? (() => { throw usage("--workspace is required outside a cloud workspace."); })(),
      agent: required(c, "agent"), message: await message(c, true), model: optional(c, "model"), effort: optional(c, "effort"),
      name: optional(c, "name"), sessionId: optional(c, "session-id"), messageId: optional(c, "message-id"),
    }) }),
  },
  "session get": { positionals: 1, run: c => c.api.request("GET", `/sessions/${id(positional(c, "session"))}`) },
  "session status": { positionals: 1, run: c => c.api.request("GET", `/sessions/${id(positional(c, "session"))}/status`) },
  "session cancel": { positionals: 1, run: c => c.api.request("POST", `/sessions/${id(positional(c, "session"))}/cancel`) },
  "session rename": { positionals: 1, options: text("name"),
    run: c => c.api.request("POST", `/sessions/${id(positional(c, "session"))}/rename`, { body: { name: required(c, "name") } }) },
  "session archive": { positionals: 1, run: c => c.api.request("POST", `/sessions/${id(positional(c, "session"))}/archive`) },
  "session unarchive": { positionals: 1, run: c => c.api.request("POST", `/sessions/${id(positional(c, "session"))}/unarchive`) },
  "session messages": { positionals: 1, options: text("after"),
    run: c => c.api.request("GET", `/sessions/${id(positional(c, "session"))}/messages`, { query: page(c, { after: optional(c, "after") }) }) },
  "session wait": { positionals: 1, options: text("timeout", "interval"), run: async c => {
    const session = positional(c, "session");
    const timeoutMs = (integer(c.values.timeout, "timeout", 1, 86_400) ?? 600) * 1000;
    const intervalMs = (integer(c.values.interval, "interval", 1, 300) ?? 2) * 1000;
    const now = c.io.now ?? Date.now, sleep = c.io.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const deadline = now() + timeoutMs;
    for (;;) {
      // A send commits its queue row before it returns, so a just-sent chat already reads working.
      const status = await c.api.request("GET", `/sessions/${id(session)}/status`) as { status?: string };
      if (status?.status === "error") return new CliResult(EXIT.runtime, status);
      if (status?.status === "idle") return status;
      if (now() + intervalMs > deadline) return new CliResult(EXIT.runtime, status, "Timed out waiting for the session.");
      await sleep(intervalMs);
    }
  } },
  "message get": { positionals: 1, options: text("session"),
    run: c => c.api.request("GET", `/sessions/${id(required(c, "session"))}/messages/${id(positional(c, "message"))}`) },
  "message send": { options: text("session", "message", "message-file", "message-id"), run: async c => {
    const body = defined({ message: await message(c, true), messageId: optional(c, "message-id") });
    return c.api.request("POST", `/sessions/${id(required(c, "session"))}/messages`, { body });
  } },
};

class CliResult {
  constructor(readonly exit: number, readonly value: unknown, readonly note?: string) {}
}

function human(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "object") return `${String(value)}\n`;
  const list = Array.isArray(value) ? value : Array.isArray((value as { data?: unknown }).data) ? (value as { data: unknown[] }).data : undefined;
  if (list) {
    const lines = list.map(item => {
      if (!item || typeof item !== "object") return String(item);
      const row = item as Record<string, unknown>;
      return ["id", "number", "status", "state", "name", "title", "repository", "repositories", "branch", "agent", "model", "type", "defaultBranch", "link"]
        .map(key => [key, Array.isArray(row[key]) ? row[key].join(", ") : row[key]] as const)
        .filter(([, item]) => item !== undefined && item !== null && typeof item !== "object").map(([key, item]) => key === "number" ? `#${item}` : String(item)).join("  ");
    });
    const more = !Array.isArray(value) && (value as { hasMore?: unknown }).hasMore === true ? ["(more: use --offset)"] : [];
    return [...lines, ...more].join("\n") + (lines.length || more.length ? "\n" : "");
  }
  return Object.entries(value as Record<string, unknown>).map(([key, item]) =>
    `${key}: ${item !== null && typeof item === "object" ? JSON.stringify(item) : String(item)}`).join("\n") + "\n";
}

export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const secrets = [io.env.ZEROS_API_KEY, io.env.ZEROS_API_TOKEN].filter((value): value is string => !!value && value.length >= 8);
  const scrub = (text: string) => secrets.reduce((result, secret) => result.split(secret).join("[redacted]"), text);
  const fail = (exit: number, text: string) => { io.stderr(`zeros: ${scrub(text)}\n`); return exit; };
  const [scope, ...rest] = argv;
  if (!scope || scope === "--help" || scope === "-h" || scope === "help") { io.stdout(HELP); return scope ? EXIT.ok : EXIT.usage; }
  if (scope === "local") return fail(EXIT.usage, "zeros local runs only in the Zeros app on your Mac. In a cloud workspace, use zeros cloud.");
  if (scope !== "cloud") return fail(EXIT.usage, `Unknown command "${scope}". Run zeros cloud --help.`);
  if (!rest.length || rest[0] === "--help" || rest[0] === "-h" || rest[0] === "help") { io.stdout(HELP); return rest.length ? EXIT.ok : EXIT.usage; }
  if (rest[0] === "tools") {
    try {
      const { values, positionals } = parseArgs({ args: rest.slice(1), options: { ...text("input", "request-id"), ...flag("json", "debug", "help") }, allowPositionals: true });
      if (values.help) { io.stdout(HELP); return EXIT.ok; }
      if (positionals.length !== 1) throw usage("Use zeros cloud tools <operation>.");
      const api = createApi(io, !!values.debug, scrub);
      const { cloudWorkspaceTool } = await import("./workspace-tools");
      const input = values.input === "-" ? await io.stdin?.() : values.input;
      if (values.input === "-" && !input) throw usage("Supply one JSON object on stdin.");
      const request = { operation: positionals[0], requestId: values["request-id"],
        input: input === undefined ? {} : JSON.parse(String(input)) };
      // The legacy Stop endpoint is also available without prompt delivery.
      // The standalone tools CLI lacks the worker configuration used by native tools.
      const delivery = request.operation === "catalog" || request.operation === "session.cancel"
        ? (await api.request("GET", "/me") as { promptDelivery?: boolean }).promptDelivery === true
        : undefined;
      const result = await cloudWorkspaceTool(api, io.env, request, true, undefined, delivery);
      io.stdout(scrub(JSON.stringify(result)) + "\n");
      return result.ok ? EXIT.ok : result.error.code === "USAGE" ? EXIT.usage : result.error.code === "AUTH_REQUIRED" ? EXIT.auth : EXIT.runtime;
    } catch (error) {
      if (error instanceof CliError) return fail(error.exit, error.message);
      return fail(EXIT.usage, "Invalid tool arguments. Run zeros cloud tools catalog.");
    }
  }
  const name = rest[0] === "me" || rest[0] === "models" ? rest[0] : `${rest[0]} ${rest[1] ?? ""}`.trim();
  const command = commands[name];
  if (!command) return fail(EXIT.usage, `Unknown command "zeros cloud ${name}". Run zeros cloud --help.`);
  const args = rest.slice(name.split(" ").length);
  let values: Context["values"], positionals: string[];
  try {
    const parsed = parseArgs({ args: [...args], options: { ...common, ...command.options }, allowPositionals: true, strict: true });
    values = parsed.values as Context["values"]; positionals = parsed.positionals;
  } catch (error) { return fail(EXIT.usage, error instanceof Error ? error.message : "Invalid options."); }
  if (values.help) { io.stdout(HELP); return EXIT.ok; }
  if (positionals.length > (command.positionals ?? 0)) return fail(EXIT.usage, `Unexpected argument "${positionals[command.positionals ?? 0]}".`);
  try {
    const api = createApi(io, values.debug === true, scrub);
    const result = await command.run({ values, positionals, api, io });
    const outcome = result instanceof CliResult ? result : new CliResult(EXIT.ok, result);
    if (values.json) { if (outcome.value !== undefined) io.stdout(`${scrub(JSON.stringify(outcome.value, null, 2))}\n`); }
    else io.stdout(scrub(human(outcome.value)));
    if (outcome.note) io.stderr(`zeros: ${outcome.note}\n`);
    return outcome.exit;
  } catch (error) {
    if (error instanceof CliError) return fail(error.exit, error.message);
    return fail(EXIT.runtime, "The command could not complete.");
  }
}
