import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  secrets: new Map<string, string>(),
  settings: {} as Record<string, unknown>,
  account: null as string | null,
  unreadable: false,
}));

vi.mock("electron", () => ({ app: { getPath: () => "/tmp", isPackaged: false }, safeStorage: {} }));
vi.mock("../secret-store", () => {
  const read = (account: string) => { if (mocks.unreadable) throw new Error("locked"); return mocks.secrets.get(account) ?? null; };
  return {
    deleteSecret: vi.fn(), getSecret: read, setSecret: vi.fn(), replaceSecretIfUnchanged: vi.fn(), updateSecretValues: vi.fn(),
    hasSecret: (account: string) => read(account) !== null,
    readSecretValues: (accounts: readonly string[]) => Object.fromEntries(accounts.map(account => [account, read(account)])),
  };
});
vi.mock("../../src/engine/settings", () => ({ opSettingsResolve: () => ({ effective: { github: mocks.settings } }), opSettingsWrite: vi.fn() }));
vi.mock("../ipc/commands/auth-session", () => ({
  getProductAccountIdForMain: () => mocks.account,
  getValidSessionForMain: vi.fn(async () => null),
}));

import { logGithubLaunchState } from "../github-auth-runtime";

const app = (owner: string) => JSON.stringify({
  method: "github-app", accessToken: "ghu_secret", refreshToken: "ghr_secret", gitHost: "github.com",
  gitHttpUsername: "x-access-token", ownerSub: owner,
});
const line = () => { const lines: string[] = []; logGithubLaunchState({ info: text => lines.push(text) }); return lines; };

beforeEach(() => { mocks.secrets.clear(); mocks.settings = {}; mocks.account = null; mocks.unreadable = false; });

// B9: after an update, Settings showed the Local method as "Choose method" and main.log had nothing to say why.
it("names the Local selection, slot owner and PAT presence at launch, never a token or an ID", () => {
  mocks.account = "account-1";
  mocks.settings = { auth_method: "github-app" };
  mocks.secrets.set("github.app", app("account-1"));
  mocks.secrets.set("github.pat.account-1", "{}");
  expect(line()).toEqual(["[github] local at launch: selected=github-app app=this_account parked=0 parked_this_account=no pat=present signed_in=yes"]);

  mocks.secrets.clear(); mocks.settings = {};
  expect(line()).toEqual(["[github] local at launch: selected=unset app=absent parked=0 parked_this_account=no pat=absent signed_in=yes"]);
});

it("still writes its line when the secret store cannot be read", () => {
  mocks.unreadable = true;
  const lines = line();
  expect(lines).toEqual(["[github] local at launch: selected=unset app=store_unreadable pat=store_unreadable signed_in=no"]);
  expect(lines.join("")).not.toMatch(/ghu_|ghr_|account-1/);
});
