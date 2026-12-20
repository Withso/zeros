import type { RemoteAgentSignInLink, RemoteAgentSignInOutcome } from "@zeros/protocol/remote-agents";
import { JsonRpcStdioClient } from "../agents/adapters/shared/jsonrpc";
import { spawnStdioAgent } from "../agents/adapters/shared/stdio-process";
import type { HostSignInTarget } from "./agent-inventory";
import type { HostLinkSignInProvider } from "./operation-params";

/**
 * One provider login a link sign-in runs: it gives a link and code, then
 * ends. `link` settles with them, or with null when the login ended first;
 * `ended` settles once its process has exited, with what the host can tell
 * of a login that saved no account (null for plain `signed-out`). `stop`
 * ends it early. Nothing it reads is logged or written to disk.
 */
export type LinkCeremony = {
  link: Promise<RemoteAgentSignInLink | null>;
  ended: Promise<{ failure: RemoteAgentSignInOutcome | null }>;
  stop(): void;
};

export type LinkStart = {
  target: HostSignInTarget;
  /** A new private folder the login runs in, which the caller removes. */
  directory: string;
  /** The sign-in environment (`hostSignInEnvironment`), and nothing else of the host's. */
  env: Record<string, string>;
  /** Checks a pinned file again just before it starts. */
  verify: (file: { executable: string; sha256: string }) => void;
};

/** Starts a login; throws when its runtime fails the check or can't start. */
export type LinkDriver = (start: LinkStart) => LinkCeremony;

/** The address Codex's login gives. Only tests point it at a synthetic issuer. */
const CODEX_ISSUER = "https://auth.openai.com";
const CODEX_USER_CODE = /^[A-Z0-9-]{4,32}$/;
/**
 * What Codex answers when it refuses device-code sign-in, rather than being
 * unreachable: 0.175.0's app-server when the issuer has it turned off, and
 * the refused request or exchange its CLI prints too.
 */
const CODEX_DEVICE_CODE_REFUSED = /device code login is not enabled|device code request failed with status|device auth failed with status/;

/** The pinned runtime's own command: the runtime, or the interpreter a script runs under, each checked again first. */
function command(start: LinkStart, args: readonly string[]): { command: string; args: string[] } {
  const { runtime } = start.target;
  start.verify(runtime);
  if (runtime.interpreter) start.verify(runtime.interpreter);
  return runtime.interpreter
    ? { command: runtime.interpreter.executable, args: [runtime.executable, ...args] }
    : { command: runtime.executable, args: [...args] };
}

/**
 * Codex: its app-server's ChatGPT device-code login, as the Local app's own
 * sign-in runs it. `account/login/start` answers a link and code, and
 * `account/login/completed` follows once the person finished, was refused,
 * or the code lapsed. The app-server saves the login where a session's Codex
 * reads it (the sign-in environment's CODEX_HOME), and `issuer` exists for
 * tests against a synthetic one.
 */
export function codexDeviceCode(options: { issuer?: string; requestTimeoutMs?: number } = {}): LinkDriver {
  const issuer = options.issuer ?? CODEX_ISSUER;
  return start => {
    const env = options.issuer ? { ...start.env, CODEX_APP_SERVER_LOGIN_ISSUER: issuer } : start.env;
    const proc = spawnStdioAgent({ ...command(start, ["app-server"]), cwd: start.directory, env, logTag: "host-sign-in" });
    // What it writes to stderr is drained, never read: it can repeat the code.
    proc.child.stderr?.resume();
    const rpc = new JsonRpcStdioClient(proc.child, { defaultTimeoutMs: options.requestTimeoutMs ?? 15_000 });
    let failure: RemoteAgentSignInOutcome | null = null;
    let loginId: string | undefined;
    let stopping = false;
    let settleCompleted!: () => void;
    const completed = new Promise<void>(resolve => { settleCompleted = resolve; });
    let settleStopped!: () => void;
    const stopped = new Promise<void>(resolve => { settleStopped = resolve; });
    // A completion can arrive before the start's answer names its login.
    const early = new Map<string, boolean>();
    let done = false;
    const complete = (refused: boolean) => {
      if (refused) failure = "device-code-unavailable";
      done = true;
      settleCompleted();
    };
    rpc.onNotification("account/login/completed", raw => {
      const result = raw as { loginId?: unknown; success?: unknown; error?: unknown } | null;
      if (typeof result?.loginId !== "string" || typeof result.success !== "boolean") return;
      const refused = !result.success && typeof result.error === "string" && CODEX_DEVICE_CODE_REFUSED.test(result.error);
      if (result.loginId === loginId) complete(refused);
      else if (!loginId && early.size < 8) early.set(result.loginId, refused);
    });

    const link = (async (): Promise<RemoteAgentSignInLink | null> => {
      await rpc.request("initialize", { clientInfo: { name: "zeros", title: "Zeros", version: "1" }, capabilities: null });
      rpc.notify("initialized", {});
      let response: { type?: unknown; loginId?: unknown; verificationUrl?: unknown; userCode?: unknown };
      try {
        response = await rpc.request("account/login/start", { type: "chatgptDeviceCode" });
      } catch (error) {
        if (error instanceof Error && CODEX_DEVICE_CODE_REFUSED.test(error.message)) failure = "device-code-unavailable";
        throw error;
      }
      if (response?.type !== "chatgptDeviceCode" || typeof response.loginId !== "string") throw new Error("unexpected-login");
      loginId = response.loginId;
      const before = early.get(loginId);
      early.clear();
      if (before !== undefined) complete(before);
      // Only the provider's own address and a code of its shape, never another target.
      if (response.verificationUrl !== `${issuer}/codex/device` || typeof response.userCode !== "string" || !CODEX_USER_CODE.test(response.userCode))
        throw new Error("unexpected-login");
      // A login already over has no link to give.
      return done ? null : { provider: "codex", url: "https://auth.openai.com/codex/device", code: response.userCode };
    })();

    const ended = (async () => {
      try {
        await Promise.race([link.then(() => completed, () => undefined), proc.exited, stopped]);
      } finally {
        // A best-effort cancel retires the ceremony before the process goes.
        if (stopping && loginId) await rpc.request("account/login/cancel", { loginId }, { timeoutMs: 1_000 }).catch(() => undefined);
        rpc.close();
        await proc.stop();
      }
      return { failure };
    })();
    return {
      link: link.then(found => stopping ? null : found, () => null),
      ended,
      stop: () => {
        stopping = true;
        settleStopped();
      },
    };
  };
}

/** How each provider gives a link, one entry per provider. */
export const HOST_LINK_SIGN_INS: Readonly<Record<HostLinkSignInProvider, LinkDriver>> = Object.freeze({
  codex: codexDeviceCode(),
});
