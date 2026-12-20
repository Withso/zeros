import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  effective: undefined as unknown,
  login: null as string | null,
  calls: [] as unknown[][],
}));
vi.mock("../use-settings", () => ({
  useResolvedSettings: (...args: unknown[]) => {
    state.calls.push(["settings", ...args]);
    return { resolved: state.effective === undefined ? null : { effective: state.effective } };
  },
}));
vi.mock("../use-github-login", () => ({
  useGithubLogin: (enabled: boolean) => {
    state.calls.push(["login", enabled]);
    return enabled ? state.login : null;
  },
}));
import { useCloudBranchPrefix } from "../use-cloud-branch-prefix";

function read(enabled = true) {
  let result: string | null | undefined;
  function Probe() {
    result = useCloudBranchPrefix(enabled);
    return null;
  }
  renderToStaticMarkup(createElement(Probe));
  return result;
}
beforeEach(() => {
  state.effective = { git: {} };
  state.login = "jordan";
  state.calls = [];
});

it("names cloud branches by the personal Settings → Git prefix, as Local does", () => {
  expect(read()).toBe("jordan");
  state.effective = { git: { branch_prefix_type: "custom", branch_prefix: "team/" } };
  expect(read()).toBe("team");
  state.effective = { git: { branch_prefix_type: "none" } };
  expect(read()).toBeNull();
  // A prefix GitHub would refuse keeps zeros/.
  state.effective = { git: { branch_prefix_type: "custom", branch_prefix: "a..b" } };
  expect(read()).toBe("zeros");
  state.effective = { git: {} };
  state.login = null;
  expect(read()).toBe("zeros");
});

it("leaves the name to the server until the settings are read, and reads nothing while disabled", () => {
  state.effective = undefined;
  expect(read()).toBeUndefined();
  state.effective = { git: {} };
  state.calls = [];
  expect(read(false)).toBeUndefined();
  expect(state.calls).toEqual([["settings", undefined, undefined, false], ["login", false]]);
});
