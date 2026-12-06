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
    deleteSecret: vi.fn(), getSecret: read, setSecret: vi.fn(), updateSecretValues: vi.fn(),
    replaceSecretIfUnchanged: vi.fn((account: string, expected: string, next: string | null) => {
      if (mocks.secrets.get(account) !== expected) return false;
      if (next === null) mocks.secrets.delete(account); else mocks.secrets.set(account, next);
      return true;
    }),
    hasSecret: (account: string) => read(account) !== null,
    readSecretAccountNames: (prefix: string) => { if (mocks.unreadable) throw new Error("locked"); return [...mocks.secrets.keys()].filter(key => key.startsWith(prefix)); },
    readSecretValues: (accounts: readonly string[]) => Object.fromEntries(accounts.map(account => [account, read(account)])),
  };
});
vi.mock("../../src/engine/settings", () => ({ opSettingsResolve: () => ({ effective: { github: mocks.settings } }), opSettingsWrite: vi.fn() }));
vi.mock("../ipc/commands/auth-session", () => ({
  getProductAccountIdForMain: () => mocks.account,
  getValidSessionForMain: vi.fn(async () => null),
}));

import { githubSelectedTokenStore, logGithubLaunchState } from "../github-auth-runtime";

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
  expect(line()).toEqual(["[github] local at launch: selected=github-app app=this_account parked=0 parked_this_account=no pat=present signed_in=yes store_entries=2"]);

  mocks.secrets.clear(); mocks.settings = {};
  expect(line()).toEqual(["[github] local at launch: selected=unset app=absent parked=0 parked_this_account=no pat=absent signed_in=yes store_entries=0"]);
});

it("still writes its line when the secret store cannot be read", () => {
  mocks.unreadable = true;
  const lines = line();
  expect(lines).toEqual(["[github] local at launch: selected=unset app=store_unreadable pat=store_unreadable signed_in=no store_entries=store_unreadable"]);
  expect(lines.join("")).not.toMatch(/ghu_|ghr_|account-1/);
});

// B9: an App slot missing at launch must have a reason in main.log; a store that lost every entry reads differently.
it("separates a missing App slot from an emptied store", () => {
  mocks.account = "account-1";
  mocks.settings = { auth_method: "github-app" };
  mocks.secrets.set("provider.claude", "{}");
  mocks.secrets.set("device.id", "{}");
  expect(line()[0]).toMatch(/ app=absent .* store_entries=2$/);
});

it("says why it removed this Mac's App connection after GitHub rejected it twice", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.account = "account-1";
  mocks.settings = { auth_method: "github-app" };
  mocks.secrets.set("github.app", app("account-1"));
  expect(await githubSelectedTokenStore.clearAfterRejection!("ghu_other")).toBe(false);
  expect(warn).not.toHaveBeenCalled();
  expect(await githubSelectedTokenStore.clearAfterRejection!("ghu_secret")).toBe(true);
  expect(mocks.secrets.has("github.app")).toBe(false);
  expect(warn.mock.calls).toEqual([["[github-app] removed this Mac's connection: rejected_twice"]]);
  warn.mockRestore();
});
