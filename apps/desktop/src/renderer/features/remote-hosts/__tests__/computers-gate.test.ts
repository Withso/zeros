// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ me: null as object | null, source: false }));
vi.mock("../../team/team-store", async original => ({
  ...await original<typeof import("../../team/team-store")>(), useTeams: () => ({ me: state.me }), getTeamStoreState: () => ({ me: state.me }),
}));
vi.mock("../../../platform/runtime", async original => ({
  ...await original<typeof import("../../../platform/runtime")>(), isLocalDevelopment: () => state.source,
}));
import { computersActive, useComputersActive, useComputersRefused } from "../computers-gate";

const account = (staffRole: string | null, remoteMachines?: boolean) => ({ user: { id: "member", staffRole }, capabilities: { createOrganization: false, remoteMachines } });
function answers(me: object | null) {
  state.me = me;
  const root = createRoot(document.createElement("div"));
  let seen = {};
  const Reads = () => { seen = { now: computersActive(), active: useComputersActive(), refused: useComputersRefused() }; return null; };
  act(() => root.render(createElement(Reads)));
  act(() => root.unmount());
  return seen;
}

afterEach(() => { state.source = false; localStorage.removeItem("zeros.internalFeatures"); });

it("goes by what Zeros says about the account, and takes no answer for a no", () => {
  const yes = { now: true, active: true, refused: false }, no = { now: false, active: false, refused: true };
  expect(answers(account(null, true))).toEqual(yes);
  localStorage.setItem("zeros.internalFeatures", JSON.stringify({ remoteWorkspaces: true }));
  window.dispatchEvent(new StorageEvent("storage", { key: "zeros.internalFeatures" }));
  expect(answers(account("owner", false))).toEqual(no);
  expect(answers(account("owner"))).toEqual(no);
  expect(answers({ user: { id: "member", staffRole: "owner" } })).toEqual(no);
  expect(answers(null)).toEqual({ now: false, active: false, refused: false });
});

it("ignores a retired opt-in even in a build from source", () => {
  state.source = true;
  expect(answers(null)).toEqual({ now: false, active: false, refused: false });
  localStorage.setItem("zeros.internalFeatures", JSON.stringify({ remoteWorkspaces: true }));
  window.dispatchEvent(new StorageEvent("storage", { key: "zeros.internalFeatures" }));
  expect(answers(null)).toEqual({ now: false, active: false, refused: false });
  expect(answers(account(null))).toEqual({ now: false, active: false, refused: true });
});
