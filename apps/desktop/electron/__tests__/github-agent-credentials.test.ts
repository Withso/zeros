import { describe, expect, it, vi } from "vitest";
import type { GithubAuthMethod } from "@zeros/protocol/github-auth";
import type { Channel } from "../../src/engine/runtime";
import {
  createAgentGitCredentialsPolicy,
  type AgentGitCredentials,
} from "../github-agent-credentials";

function policy(options: {
  channel: Channel;
  setting?: AgentGitCredentials | null;
  method?: GithubAuthMethod | null;
  ownLogin?: boolean | Error;
}) {
  let setting = options.setting ?? null;
  const hasOwnLogin = vi.fn(async () => {
    if (options.ownLogin instanceof Error) throw options.ownLogin;
    return options.ownLogin ?? false;
  });
  const writeSetting = vi.fn((mode: AgentGitCredentials) => { setting = mode; });
  const value = createAgentGitCredentialsPolicy({
    channel: () => options.channel,
    readSetting: () => setting,
    writeSetting,
    readSelectedMethod: () => options.method ?? null,
    hasOwnLogin,
  });
  return { policy: value, hasOwnLogin, writeSetting, setting: () => setting };
}

describe("whose Git login Local agents use on this Mac", () => {
  it("keeps the Zeros method in development without probing or recording", async () => {
    const { policy: p, hasOwnLogin, writeSetting } = policy({ channel: "dev", setting: "own", method: "pat", ownLogin: true });
    expect(p.current()).toBe("zeros");
    expect(p.state()).toEqual({ mode: "zeros", notice: false });
    expect(p.migrate()).toBeNull();
    expect(() => p.useOwnLogin()).toThrow();
    expect(hasOwnLogin).not.toHaveBeenCalled();
    expect(writeSetting).not.toHaveBeenCalled();
  });
});

describe.each(["alpha", "stable"] as const)("Local agent Git login on %s", channel => {
  it.each(["own", "zeros"] as const)("keeps a saved %s choice without a probe", setting => {
    const { policy: p, hasOwnLogin, writeSetting } = policy({ channel, method: "gh-cli", setting });
    expect(p.current()).toBe(setting);
    expect(p.migrate()).toBeNull();
    expect(hasOwnLogin).not.toHaveBeenCalled();
    expect(writeSetting).not.toHaveBeenCalled();
  });

  it.each([null, "gh-cli"] as const)("moves a Mac with %s selected to its own login without probing", async (method) => {
    const { policy: p, hasOwnLogin, setting } = policy({ channel, method });
    expect(p.current()).toBe("zeros");
    await expect(p.migrate()).resolves.toBe("own");
    expect(hasOwnLogin).not.toHaveBeenCalled();
    expect(setting()).toBe("own");
    expect(p.current()).toBe("own");
    expect(p.state()).toEqual({ mode: "own", notice: false });
  });

  it.each(["github-app", "pat"] as const)("moves a Mac on %s once its own login is found", async (method) => {
    const { policy: p, hasOwnLogin } = policy({ channel, method, ownLogin: true });
    await expect(p.migrate()).resolves.toBe("own");
    expect(hasOwnLogin).toHaveBeenCalledOnce();
    expect(p.migrate()).toBeNull();
    expect(p.state()).toEqual({ mode: "own", notice: false });
  });

  it.each([false, new Error("probe failed")])("keeps a Mac on the Zeros method with a notice when no own login is found (%s)", async (ownLogin) => {
    const { policy: p } = policy({ channel, method: "github-app", ownLogin });
    await expect(p.migrate()).resolves.toBe("zeros");
    expect(p.current()).toBe("zeros");
    expect(p.state()).toEqual({ mode: "zeros", notice: true });

    p.useOwnLogin();
    expect(p.current()).toBe("own");
    expect(p.state()).toEqual({ mode: "own", notice: false });
  });

  it("runs the migration once per Mac", async () => {
    const { policy: p, hasOwnLogin } = policy({ channel, method: "pat", ownLogin: true });
    const first = p.migrate();
    expect(p.migrate()).toBeNull();
    await first;
    expect(p.migrate()).toBeNull();
    expect(hasOwnLogin).toHaveBeenCalledOnce();
  });

  it("keeps a choice made while the probe runs", async () => {
    let finish!: (value: boolean) => void;
    let setting: AgentGitCredentials | null = null;
    const p = createAgentGitCredentialsPolicy({
      channel: () => channel,
      readSetting: () => setting,
      writeSetting: (mode) => { setting = mode; },
      readSelectedMethod: () => "pat",
      hasOwnLogin: () => new Promise<boolean>((resolve) => { finish = resolve; }),
    });
    const migration = p.migrate();
    p.useOwnLogin();
    finish(false);
    await expect(migration).resolves.toBe("own");
    expect(setting).toBe("own");
  });
});
