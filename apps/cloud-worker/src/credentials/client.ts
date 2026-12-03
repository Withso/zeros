import { spawn } from "node:child_process";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";
import { githubEnvironment } from "./github";
import { githubAuthenticationMessage } from "./github-failure";
import { askpass, brokerRequest, executionContext, gitCredential, token } from "./broker";

export { askpass, brokerRequest, gitCredential };

type GhExecution = (args: string[], environment: NodeJS.ProcessEnv) => Promise<number | { code: number; unauthorized: boolean }>;
export const ghExecution = (binary = "/usr/bin/gh"): GhExecution => (args, env) => new Promise(resolve => {
  const child = spawn(binary, args, { env, stdio: ["inherit", "inherit", "pipe"] });
  let tail = "", unauthorized = false;
  child.stderr!.on("data", (data: Buffer) => {
    process.stderr.write(data);
    tail = (tail + data.toString("utf8")).slice(-4096);
    unauthorized ||= /\bHTTP 401\b/.test(tail);
  });
  const interrupt = () => child.kill("SIGINT"), terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt); process.on("SIGTERM", terminate);
  const cleanup = () => { process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", terminate); };
  child.once("error", () => { cleanup(); resolve(1); });
  child.once("close", (code, signal) => { cleanup(); resolve({ code: code ?? (signal === "SIGINT" ? 130 : 1), unauthorized }); });
});
const executeGh = ghExecution();

/** Where `gh pr create` (or its alias `new`) made a PR: the repository `-R/--repo` names (the last one, as gh reads it),
 * else gh's working directory. Undefined for any other command; null for a repository on another host or unparsable. */
export function prCreated(args: readonly string[]): { repository: string } | { cwd: string } | null | undefined {
  let command = 0, named: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--") break;
    if (arg === "-R" || arg === "--repo") { named = args[++index]; continue; }
    if (arg.startsWith("--repo=")) { named = arg.slice(7); continue; }
    if (arg.startsWith("-R")) { named = arg.slice(2); continue; }
    if (arg.startsWith("-")) continue;
    if (command === 0 && arg === "pr") command = 1;
    else if (command === 1 && (arg === "create" || arg === "new")) command = 2;
    else if (command < 2) return undefined;
  }
  if (command < 2) return undefined;
  if (named === undefined) return { cwd: process.cwd() };
  const match = /^(?:(?:https:\/\/)?github\.com\/)?([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/i.exec(named);
  return match ? { repository: `${match[1]}/${match[2]}` } : null;
}

/** gh gets its token only for this process; the agent parent inherits broker
 * wiring, and no auth login/store command is used. Mutations are never retried. */
export async function runGh(args: string[], source: NodeJS.ProcessEnv = process.env, execute: GhExecution = executeGh): Promise<number> {
  const socketPath = source.GH_ZEROS_BROKER_SOCKET ?? "";
  const login = await token(socketPath, "user-token");
  const wiring = githubEnvironment(socketPath, source.GIT_ASKPASS ?? "/opt/zeros/worker/bin/git-askpass");
  const contextId = executionContext(source);
  const env = { ...workerChildEnvironment(source, wiring, {}, contextId ? { ZEROS_EXECUTION_CONTEXT: contextId } : {}), GH_TOKEN: login, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" };
  const result = await execute(args, env), code = typeof result === "number" ? result : result.code;
  if (code !== 0 && typeof result !== "number" && result.unauthorized)
    await brokerRequest(socketPath, "report-failure", { purpose: "gh", rejectedToken: login }).catch(error => { process.stderr.write(githubAuthenticationMessage(error) + "\n"); });
  const pr = args.indexOf("pr"), api = args.indexOf("api"), created = prCreated(args);
  const mutation = created !== undefined || (pr >= 0 && ["create", "edit", "ready", "merge", "close", "reopen", "review", "comment"].includes(args[pr + 1])) || (api >= 0 && args.some(arg => /^(POST|PATCH|PUT|DELETE)$/.test(arg)));
  if (code === 0 && mutation) await brokerRequest(socketPath, "changed", undefined, undefined, created ?? undefined).catch(() => {});
  return code;
}

