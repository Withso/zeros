import { spawn } from "node:child_process";
import { workerChildEnvironment } from "../drivers/shared/agent-environment";
import { githubEnvironment } from "./github";
import { githubAuthenticationMessage } from "./github-failure";
import { askpass, brokerRequest, executionContext, gitCredential, token } from "./broker";

export { askpass, brokerRequest, gitCredential };

type GhResult = { code: number; unauthorized: boolean; stdout?: string };
type GhExecution = (args: string[], environment: NodeJS.ProcessEnv, capture: boolean) => Promise<number | GhResult>;
/** Run gh with this process's stdin and stdout, relaying stderr to read a 401. `capture`: also keep the tail of its
 * stdout, relayed byte for byte in order; only for a stdout that is not a terminal, where inheriting would give gh
 * the same pipe-like stream (a terminal would change what gh prints). */
export function spawnGh(binary: string, args: string[], env: NodeJS.ProcessEnv, capture: boolean): Promise<GhResult | 1> {
  return new Promise(resolve => {
    const child = spawn(binary, args, { env, stdio: ["inherit", capture ? "pipe" : "inherit", "pipe"] });
    let tail = "", unauthorized = false, output = "";
    child.stderr!.on("data", (data: Buffer) => {
      process.stderr.write(data);
      tail = (tail + data.toString("utf8")).slice(-4096);
      unauthorized ||= /\bHTTP 401\b/.test(tail);
    });
    if (capture) {
      child.stdout!.on("data", (data: Buffer) => { output = (output + data.toString("latin1")).slice(-4096); });
      child.stdout!.pipe(process.stdout, { end: false });
      // The reader went away: close gh's end too, so its next write fails as it would on the inherited stream.
      const closed = () => { child.stdout!.unpipe(process.stdout); child.stdout!.destroy(); };
      process.stdout.once("error", closed);
      child.once("close", () => process.stdout.removeListener("error", closed));
    }
    const interrupt = () => child.kill("SIGINT"), terminate = () => child.kill("SIGTERM");
    process.on("SIGINT", interrupt); process.on("SIGTERM", terminate);
    const cleanup = () => { process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", terminate); };
    child.once("error", () => { cleanup(); resolve(1); });
    child.once("close", (code, signal) => {
      cleanup();
      resolve({ code: code ?? (signal === "SIGINT" ? 130 : 1), unauthorized, ...(capture ? { stdout: output } : {}) });
    });
  });
}
const executeGh: GhExecution = (args, env, capture) => spawnGh("/usr/bin/gh", args, env, capture);

/** `gh pr create` (or its alias `new`), after any `-R/--repo` flags, as Conductor's wrapper recognizes it. */
export function isPrCreate(args: readonly string[]): boolean {
  let pr = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "-R" || arg === "--repo") { index++; continue; }
    if (arg.startsWith("-R") || arg.startsWith("--repo=")) continue;
    if (arg === "pr" && !pr) { pr = true; continue; }
    return pr && (arg === "create" || arg === "new");
  }
  return false;
}
const PULL_REQUEST_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]{0,9}/g;

/** gh gets its token only for this process; the agent parent inherits broker
 * wiring, and no auth login/store command is used. Mutations are never retried. */
export async function runGh(args: string[], source: NodeJS.ProcessEnv = process.env, execute: GhExecution = executeGh): Promise<number> {
  const socketPath = source.GH_ZEROS_BROKER_SOCKET ?? "";
  const login = await token(socketPath, "user-token");
  const wiring = githubEnvironment(socketPath, source.GIT_ASKPASS ?? "/opt/zeros/worker/bin/git-askpass");
  const contextId = executionContext(source);
  const env = { ...workerChildEnvironment(source, wiring, {}, contextId ? { ZEROS_EXECUTION_CONTEXT: contextId } : {}), GH_TOKEN: login, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" };
  const created = isPrCreate(args);
  const result = await execute(args, env, created && !process.stdout.isTTY), code = typeof result === "number" ? result : result.code;
  if (code !== 0 && typeof result !== "number" && result.unauthorized)
    await brokerRequest(socketPath, "report-failure", { purpose: "gh", rejectedToken: login }).catch(error => { process.stderr.write(githubAuthenticationMessage(error) + "\n"); });
  const pr = args.indexOf("pr"), api = args.indexOf("api");
  const mutation = created || (pr >= 0 && ["create", "edit", "ready", "merge", "close", "reopen", "review", "comment"].includes(args[pr + 1])) || (api >= 0 && args.some(arg => /^(POST|PATCH|PUT|DELETE)$/.test(arg)));
  // The PR it created, reported to the worker once so the control plane need not look for it: the last URL printed.
  const pullRequest = code === 0 && created && typeof result !== "number" ? result.stdout?.match(PULL_REQUEST_URL)?.at(-1) : undefined;
  if (code === 0 && mutation) await brokerRequest(socketPath, "changed", undefined, undefined, pullRequest).catch(() => {});
  return code;
}

