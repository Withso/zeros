import { normalizeCodexUsage, type ProviderUsageData } from "./provider-usage";
import { stripVTControlCharacters } from "node:util";
import {
  providerUsageIdentity,
  type BrowserSubscriptionProvider,
} from "@zeros/protocol/provider-auth";
import { JsonRpcStdioClient } from "../src/engine/agents/adapters/shared/jsonrpc";
import {
  spawnStdioAgent,
  type StdioAgentProcess,
} from "../src/engine/agents/adapters/shared/stdio-process";
import type { GetAccountResponse } from "../src/engine/agents/adapters/codex/generated/v2/GetAccountResponse";
import type { LoginAccountResponse } from "../src/engine/agents/adapters/codex/generated/v2/LoginAccountResponse";
import type { AccountLoginCompletedNotification } from "../src/engine/agents/adapters/codex/generated/v2/AccountLoginCompletedNotification";
import {
  SubscriptionError,
  type SubscriptionAccount,
  type SubscriptionDriver,
  type SubscriptionFailure,
} from "./provider-subscription-controller";

const FAILURE_LINE =
  /\b(?:error|fail(?:ed|ure)?|invalid|expired|denied|unauthori[sz]ed|forbidden|not (?:allowed|enabled|available|found|permitted)|unable|could ?n[o']t|cannot|can't|disabled|turned off|no (?:active )?(?:subscription|plan)|rate.?limit(?:ed)?|timed? ?out)\b/i;

/** The last short failure line the Claude CLI printed, without links or
 * token-like runs, plus plain advice for the common causes. The raw output
 * never leaves Electron main. */
export function claudeSignInFailure(
  output: string,
): SubscriptionFailure | undefined {
  const lines = stripVTControlCharacters(output).split(/\r\n|\r|\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!FAILURE_LINE.test(lines[index])) continue;
    const reason = lines[index]
      .replace(/[a-z][a-z0-9+.-]*:\/\/\S*/gi, " ")
      .replace(/\b(?:sk-ant-|sk-|ghp_|gho_|ghs_)\S*/gi, " ")
      .replace(/[A-Za-z0-9_\-+/=#.~%]{24,}/g, " ")
      .replace(/^[\s>*•✗✘×!-]*(?:error\s*:\s*)?/i, "")
      .replace(/\s+/g, " ")
      .trim();
    if ((reason.match(/[a-z]/gi)?.length ?? 0) < 4) continue;
    const short = reason.length > 150 ? `${reason.slice(0, 149).trimEnd()}…` : reason;
    return { reason: short, advice: claudeSignInAdvice(short) };
  }
  return undefined;
}

function claudeSignInAdvice(reason: string): string | undefined {
  if (
    /\b(?:invalid|expired|wrong|incorrect|bad)\b/i.test(reason) &&
    /\b(?:code|grant|state|authori[sz]ation)\b/i.test(reason)
  )
    return "The sign-in code was wrong or had expired. Connect again and paste the newest code.";
  if (
    /\b(?:subscription|plan)\b/i.test(reason) &&
    /\b(?:no|not|without|requires?|missing|inactive)\b/i.test(reason)
  )
    return "This account has no Claude plan. Use an API key instead.";
  return undefined;
}

export interface SubscriptionRuntime {
  command: string;
  argsPrefix?: string[];
  cwd: string;
  env: Record<string, string>;
  cleanup(): Promise<void>;
}
interface Dependencies {
  resolveRuntime(): Promise<SubscriptionRuntime>;
  openBrowser(url: string): Promise<void>;
  spawn?: typeof spawnStdioAgent;
  /** Device CLI detection also accepts its native API credential. Browser
   * account ceremonies and usage reads still require a subscription. */
  allowApiKey?: boolean;
  /** Cloud import uses an isolated profile and the native device ceremony. */
  onDeviceCode?: (code: { verificationUrl: "https://auth.openai.com/codex/device"; userCode: string }) => void;
}

/** Auth processes inherit config roots, locale, keychain access and network
 * settings. API keys, model-only tokens, engine secrets and preload injection
 * variables must not select a different account or execute code on login. */
export function subscriptionEnvironment(
  source: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      value !== undefined &&
      /^(?:HOME|USER|LOGNAME|SHELL|PATH|TMPDIR|TMP|TEMP|LANG|LANGUAGE|LC_\w+|TZ|XDG_(?:CONFIG|CACHE|DATA|STATE)_HOME|(?:https?|all|no)_proxy|(?:HTTPS?|ALL|NO)_PROXY|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS|CLAUDE_CONFIG_DIR|CODEX_HOME|SYSTEMROOT|WINDIR)$/i.test(
        key,
      )
    )
      env[key] = value;
  }
  // The native host opens the validated URL exactly once. Claude's CLI still
  // prints its URL and accepts the documented code fallback on piped stdin.
  env.BROWSER = "/usr/bin/true";
  env.NO_COLOR = "1";
  return env;
}

export function subscriptionBrowserUrl(
  provider: BrowserSubscriptionProvider,
  raw: string,
): string {
  try {
    const url = new URL(raw);
    const allowed =
      provider === "claude"
        ? (url.origin === "https://claude.com" &&
            url.pathname === "/cai/oauth/authorize") ||
          (url.origin === "https://claude.ai" &&
            url.pathname === "/oauth/authorize")
        : url.origin === "https://auth.openai.com" &&
          url.pathname === "/oauth/authorize";
    if (!allowed || url.username || url.password || url.hash) throw new Error();
    return url.href;
  } catch {
    throw new SubscriptionError("browser");
  }
}

function metadata(value: unknown, limit: number): string | undefined {
  return typeof value === "string" &&
    value.length <= limit &&
    !/[\r\n\0]/.test(value)
    ? value
    : undefined;
}

/** Uses only native authentication commands. No thread, prompt, repository
 * trust decision, agent tool, or model invocation occurs during connection. */
export function createSubscriptionDriver(
  provider: "claude" | "codex",
  deps: Dependencies,
): SubscriptionDriver & {
  readUsage(signal: AbortSignal): Promise<ProviderUsageData>;
} {
  const spawn = deps.spawn ?? spawnStdioAgent;
  const withRuntime = async <T>(
    signal: AbortSignal,
    run: (runtime: SubscriptionRuntime) => Promise<T>,
  ): Promise<T> => {
    signal.throwIfAborted();
    const runtime = await deps.resolveRuntime();
    try {
      signal.throwIfAborted();
      return await run(runtime);
    } finally {
      await runtime.cleanup();
    }
  };
  const withProcess = async <T>(
    runtime: SubscriptionRuntime,
    args: string[],
    signal: AbortSignal,
    run: (proc: StdioAgentProcess) => Promise<T>,
  ): Promise<T> => {
    signal.throwIfAborted();
    const proc = spawn({
      command: runtime.command,
      args: [...(runtime.argsPrefix ?? []), ...args],
      cwd: runtime.cwd,
      env: runtime.env,
    });
    // EPIPE can race a browser callback or cancellation; it must never become an
    // unhandled stream error in Electron main. The owned operation reports it.
    proc.child.stdin?.on("error", () => {});
    proc.child.stderr?.resume();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new SubscriptionError("failed"));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([run(proc), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      await proc.stop();
    }
  };
  const openBrowser = async (raw: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    const url = subscriptionBrowserUrl(provider, raw);
    try {
      await deps.openBrowser(url);
    } catch {
      throw new SubscriptionError("browser");
    }
    signal.throwIfAborted();
  };

  const readClaude = (runtime: SubscriptionRuntime, signal: AbortSignal, allowApiKey = false) =>
    withProcess(
      runtime,
      ["auth", "status", "--json"],
      signal,
      async (proc): Promise<SubscriptionAccount> => {
        let output = "";
        let overflow = false;
        proc.child.stdout?.on("data", (chunk: Buffer) => {
          if (output.length + chunk.length > 65_536) {
            overflow = true;
            return;
          }
          output += chunk.toString();
        });
        const result = await proc.exited;
        if (result.error || result.signal || overflow)
          throw new SubscriptionError("status");
        const status = JSON.parse(output) as Record<string, unknown>;
        if (allowApiKey && status.loggedIn === true && status.authMethod === "api_key")
          return { state: "connected" };
        if (status.loggedIn !== true || status.authMethod !== "claude.ai")
          return { state: "disconnected" };
        return {
          state: "connected",
          email: metadata(status.email, 320),
          plan: metadata(status.subscriptionType, 100),
          organization: metadata(status.orgName, 320),
        };
      },
    );

  const withCodex = <T>(
    runtime: SubscriptionRuntime,
    signal: AbortSignal,
    run: (rpc: JsonRpcStdioClient, proc: StdioAgentProcess) => Promise<T>,
  ) =>
    withProcess(runtime, ["app-server"], signal, async (proc) => {
      const rpc = new JsonRpcStdioClient(proc.child, {
        defaultTimeoutMs: 15_000,
      });
      try {
        await rpc.request("initialize", {
          clientInfo: { name: "zeros", title: "Zeros", version: "1" },
          capabilities: null,
        });
        rpc.notify("initialized", {});
        return await run(rpc, proc);
      } finally {
        rpc.close();
      }
    });
  const readCodex = async (
    rpc: JsonRpcStdioClient,
    allowApiKey = false,
  ): Promise<SubscriptionAccount> => {
    const { account } = await rpc.request<GetAccountResponse>("account/read", {
      refreshToken: true,
    });
    if (allowApiKey && account?.type === "apiKey") return { state: "connected" };
    if (account?.type !== "chatgpt") return { state: "disconnected" };
    return {
      state: "connected",
      email: metadata(account.email, 320),
      plan: metadata(account.planType, 100),
    };
  };

  return {
    readUsage: (signal) =>
      withRuntime(signal, (runtime) => {
        if (provider !== "codex") throw new Error("Unsupported usage reader.");
        return withCodex(runtime, signal, async (rpc) => {
          const account = await readCodex(rpc);
          if (account.state !== "connected")
            throw new Error("No subscription connected.");
          const response = await rpc.request<{ rateLimits: unknown }>(
            "account/rateLimits/read",
            undefined,
          );
          const after = await readCodex(rpc);
          const identity = providerUsageIdentity(account);
          if (
            !identity ||
            after.state !== "connected" ||
            providerUsageIdentity(after) !== identity
          )
            throw new Error("The usage account changed.");
          return { ...normalizeCodexUsage(response.rateLimits), identity };
        });
      }),
    read: (signal) =>
      withRuntime(signal, (runtime) =>
        provider === "claude"
          ? readClaude(runtime, signal, deps.allowApiKey)
          : withCodex(runtime, signal, rpc => readCodex(rpc, deps.allowApiKey)),
      ),
    login: ({ signal, onCodeRequired, onCredentialsCommitted }) =>
      withRuntime(signal, async (runtime) => {
        if (provider === "claude") {
          await withProcess(
            runtime,
            ["auth", "login", "--claudeai"],
            signal,
            async (proc) => {
              const tails = { stdout: "", stderr: "" };
              let opened: Promise<void> | undefined;
              let codeReady = false;
              let fail!: (error: unknown) => void;
              const failed = new Promise<never>((_, reject) => {
                fail = reject;
              });
              const onData = (stream: "stdout" | "stderr", chunk: Buffer) => {
                // Parse only complete URL tokens; stdout may split PKCE parameters
                // across chunks. Neither raw output nor authorization URLs leave main.
                tails[stream] = (tails[stream] + chunk.toString()).slice(-16_384);
                const tail = stripVTControlCharacters(tails[stream]);
                if (!opened) {
                  for (const match of tail.matchAll(/https:\/\/[^\s<>"']+(?=[\s<>"'])/g)) {
                    // Help/update links are not authorization URLs. Ignore them
                    // without ending the real native sign-in ceremony.
                    try { subscriptionBrowserUrl(provider, match[0]); } catch { continue; }
                    opened = openBrowser(match[0], signal);
                    void opened.catch(fail);
                    break;
                  }
                }
                if (
                  opened &&
                  !codeReady &&
                  /(?:paste|enter)[^\r\n]{0,100}code/i.test(tail)
                ) {
                  codeReady = true;
                  onCodeRequired((code) => {
                    signal.throwIfAborted();
                    if (!proc.child.stdin?.writable)
                      throw new SubscriptionError("failed");
                    proc.child.stdin.write(`${code}\n`);
                  });
                }
              };
              const onStdout = (chunk: Buffer) => onData("stdout", chunk);
              const onStderr = (chunk: Buffer) => onData("stderr", chunk);
              proc.child.stdout?.on("data", onStdout);
              proc.child.stderr?.on("data", onStderr);
              // Observe native completion even when cancellation wins the
              // process race. A successful exit precedes our status/cleanup.
              const exited = proc.exited.then((result) => {
                if (opened && result.code === 0 && !result.error && !result.signal)
                  onCredentialsCommitted?.();
                return result;
              });
              try {
                const result = await Promise.race([exited, failed]);
                if (
                  !opened ||
                  result.code !== 0 ||
                  result.error ||
                  result.signal
                )
                  throw new SubscriptionError(
                    "failed",
                    signal.aborted
                      ? undefined
                      : (claudeSignInFailure(tails.stderr) ??
                          claudeSignInFailure(tails.stdout)),
                  );
                await opened;
              } finally {
                proc.child.stdout?.off("data", onStdout);
                proc.child.stderr?.off("data", onStderr);
                tails.stdout = tails.stderr = "";
              }
            },
          );
          return readClaude(runtime, signal);
        }
        return withCodex(runtime, signal, async (rpc, proc) => {
          let loginId: string | undefined;
          let canceling: Promise<unknown> | undefined;
          const cancel = () => {
            if (loginId)
              canceling ??= rpc
                .request(
                  "account/login/cancel",
                  { loginId },
                  { timeoutMs: 1_000 },
                )
                .catch(() => {});
          };
          let settle!: (result: AccountLoginCompletedNotification) => void;
          const completed = new Promise<AccountLoginCompletedNotification>(
            (resolve) => {
              settle = resolve;
            },
          );
          const complete = (result: AccountLoginCompletedNotification) => {
            if (result.success) onCredentialsCommitted?.();
            settle(result);
          };
          const early = new Map<string, AccountLoginCompletedNotification>();
          rpc.onNotification("account/login/completed", (raw) => {
            const result = raw as AccountLoginCompletedNotification;
            if (
              typeof result?.loginId !== "string" ||
              typeof result.success !== "boolean"
            )
              return;
            if (result.loginId === loginId) complete(result);
            else if (!loginId && early.size < 8)
              early.set(result.loginId, result);
          });
          try {
            const response = await rpc.request<LoginAccountResponse>(
              "account/login/start",
              deps.onDeviceCode ? { type: "chatgptDeviceCode" } : { type: "chatgpt", useHostedLoginSuccessPage: true },
            );
            if (response.type !== (deps.onDeviceCode ? "chatgptDeviceCode" : "chatgpt") ||
              (response.type !== "chatgpt" && response.type !== "chatgptDeviceCode"))
              throw new SubscriptionError("failed");
            loginId = response.loginId;
            signal.addEventListener("abort", cancel, { once: true });
            if (signal.aborted) cancel();
            const existing = early.get(loginId);
            early.clear();
            if (existing) complete(existing);
            if (response.type === "chatgptDeviceCode") {
              // The pinned native runtime supplies only a public verification
              // URL and one-time code. Never accept arbitrary browser targets.
              if (response.verificationUrl !== "https://auth.openai.com/codex/device" ||
                !/^[A-Z0-9-]{4,32}$/.test(response.userCode)) throw new SubscriptionError("failed");
              signal.throwIfAborted();
              deps.onDeviceCode?.({ verificationUrl: response.verificationUrl, userCode: response.userCode });
            } else await openBrowser(response.authUrl, signal);
            const result = await Promise.race([
              completed,
              proc.exited.then(() => {
                throw new SubscriptionError("failed");
              }),
            ]);
            if (!result.success) throw new SubscriptionError("failed");
            return await readCodex(rpc);
          } finally {
            // Closing the process tears down the callback server too. A best-effort
            // structured cancel retires the provider's ceremony before that close.
            signal.removeEventListener("abort", cancel);
            if (signal.aborted) cancel();
            await canceling;
            early.clear();
          }
        });
      }),
  };
}
