import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetLoginShellPathForTests } from "../agents/adapters/shared/login-shell-path";
import { completeAgentSpawnEnv } from "../agents/adapters/shared/config-isolation";
import {
  agentGitCredentialsMode,
  closeGitCredentialBrokerForTesting,
  setAgentGitCredentials,
  setGitCredentialSourceForTesting,
  terminalGitCredentialEnvironment,
} from "../git/credential-broker";
import { ZerosEngine } from "../index";
import type { TransportClient } from "../transport/types";

type SpawnOptions = { cwd?: string; workspaceId?: string; env?: Record<string, string>; cliBinary?: string };
interface Internals {
  handleHostControlLine(line: string): void;
  workspace: { resolveCwd(workspaceId: string): string };
  pty: { isWithinAllowed(path: string): boolean };
  agentSpawnOpts(message: SpawnOptions, client: TransportClient, stage: "newSession" | "loadSession" | "forkSession"): Promise<SpawnOptions>;
}

const BROKER_ENV = /^ZEROS_(GIT_AUTH|REAL)_/;
const isShimDirectory = (entry: string) => path.basename(entry).startsWith("zeros-git-auth-");
const client = (kind: "local" | "cloud"): TransportClient => ({ id: `${kind}-client`, kind, send: vi.fn(), close: vi.fn() });

describe("whose Git login Local agents use", () => {
  let root: string;
  let engine: Internals;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-agent-git-login-")));
    engine = new ZerosEngine({ root, port: 29_887 }) as unknown as Internals;
    setGitCredentialSourceForTesting({
      supports: ({ protocol, host }) => protocol === "https" && host === "github.com",
      getCredential: async () => ({ username: "x-access-token", password: "zeros-selected-secret" }),
    });
  });

  afterEach(async () => {
    resetLoginShellPathForTests();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    setAgentGitCredentials("zeros");
    setGitCredentialSourceForTesting(null);
    await closeGitCredentialBrokerForTesting();
    await rm(root, { recursive: true, force: true });
  });

  function pushCredential(agentCredentials?: unknown) {
    engine.handleHostControlLine(JSON.stringify({
      type: "host.githubCredential",
      method: "gh-cli",
      credential: null,
      ...(agentCredentials === undefined ? {} : { agentCredentials }),
    }));
  }

  it("takes the mode from the host and keeps a host without the field on the Zeros method", () => {
    pushCredential("own");
    expect(agentGitCredentialsMode()).toBe("own");
    pushCredential();
    expect(agentGitCredentialsMode()).toBe("zeros");
    pushCredential("own");
    pushCredential("something-else");
    expect(agentGitCredentialsMode()).toBe("zeros");
  });

  it.each(["newSession", "loadSession", "forkSession"] as const)(
    "uses the fresh shell PATH for %s with the person's own Git login",
    async stage => {
      pushCredential("own");
      vi.stubEnv("PATH", "/previous:/usr/bin");
      engine.handleHostControlLine(JSON.stringify({ type: "host.loginShellPending" }));
      const launch = engine.agentSpawnOpts({ cwd: root }, client("local"), stage);
      const data = { path: "/new-tools:/usr/bin", variables: {}, confirmed: true };
      engine.handleHostControlLine(JSON.stringify({ type: "host.loginShell", data }));
      expect((await launch).env?.PATH).toBe(data.path);
    },
  );

  it.each(["Personal", "organization-owned"])("gives a %s Local agent no broker variables or shim directories in own mode", async (owner) => {
    const zeros = await engine.agentSpawnOpts({ cwd: root, workspaceId: `${owner}-ws`, env: { KEEP: "1" } }, client("local"), "newSession");
    expect(zeros.env?.ZEROS_GIT_AUTH_SOCKET).toBeTruthy();
    expect(isShimDirectory(zeros.env!.PATH!.split(path.delimiter)[0]!)).toBe(true);

    pushCredential("own");
    const own = await engine.agentSpawnOpts({ cwd: root, workspaceId: `${owner}-ws`, env: { KEEP: "1", ...zeros.env } }, client("local"), "newSession");
    expect(own.env?.KEEP).toBe("1");
    expect(Object.keys(own.env!).filter((name) => BROKER_ENV.test(name))).toEqual([]);
    expect(own.env!.PATH!.split(path.delimiter).some(isShimDirectory)).toBe(false);
    expect(own.workspaceId).toBe(`${owner}-ws`);
  });

  it("leaves a remote client's spawn path unchanged in own mode", async () => {
    vi.spyOn(engine.workspace, "resolveCwd").mockReturnValue(root);
    vi.spyOn(engine.pty, "isWithinAllowed").mockReturnValue(true);
    const message = { workspaceId: "ws-1", env: { OPENAI_MODEL: "gpt-5.6-sol", PATH: "/client/bin" } };
    engine.handleHostControlLine(JSON.stringify({ type: "host.loginShellPending" }));
    const zeros = await engine.agentSpawnOpts(message, client("cloud"), "newSession");
    pushCredential("own");
    expect(await engine.agentSpawnOpts(message, client("cloud"), "newSession")).toEqual(zeros);
  });

  it("opens a Local terminal with the Zeros shims, or with the person's own login in own mode", async () => {
    const base = { HOME: root, PATH: process.env.PATH ?? "" };
    const zeros = await terminalGitCredentialEnvironment("workspace:ws", base);
    expect(zeros.ZEROS_GIT_AUTH_SOCKET).toBeTruthy();
    expect(isShimDirectory(zeros.PATH!.split(path.delimiter)[0]!)).toBe(true);

    pushCredential("own");
    const own = await terminalGitCredentialEnvironment("workspace:ws", zeros);
    expect(Object.keys(own).filter((name) => BROKER_ENV.test(name))).toEqual([]);
    expect(own.PATH!.split(path.delimiter).some(isShimDirectory)).toBe(false);
    expect(own.HOME).toBe(root);
  });

  it("removes broker variables an agent would inherit from the engine itself in own mode", () => {
    vi.stubEnv("ZEROS_GIT_AUTH_SOCKET", "/tmp/parent-broker.sock");
    vi.stubEnv("ZEROS_REAL_GIT_PATH", "/usr/bin/git");
    expect(completeAgentSpawnEnv(undefined).ZEROS_GIT_AUTH_SOCKET).toBe("/tmp/parent-broker.sock");
    setAgentGitCredentials("own");
    const env = completeAgentSpawnEnv({ ZEROS_GIT_AUTH_HELPER: "/tmp/helper" });
    expect(Object.keys(env).filter((name) => BROKER_ENV.test(name))).toEqual([]);
  });
});
