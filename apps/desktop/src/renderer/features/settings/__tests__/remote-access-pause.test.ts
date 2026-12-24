// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAccessPause } from "@zeros/protocol/remote-machines";

const api = vi.hoisted(() => ({ remoteAccessPause: vi.fn(), setRemoteAccessPause: vi.fn() }));
const said = vi.hoisted(() => vi.fn());
vi.mock("../../team/control-plane", async original => ({ ...await original<object>(), CONTROL_PLANE_URL: "https://zeros.example", controlPlane: api }));
vi.mock("../../../shared/ui/primitives/elements", () => ({ toast: { error: said } }));
let generation = 0, role = "platform_owner";
vi.mock("../../team/team-store", () => ({ getOrganizationStoreGeneration: () => generation, useTeams: () => ({ me: { user: { id: "me", staffRole: role } } }) }));

import { ControlPlaneError } from "../../team/control-plane";
import { RemoteAccessPauseRow } from "../remote-access-pause";

const ON: RemoteAccessPause = { paused: false, byServer: false, changedAt: null, changedBy: null, reason: null };
const PAUSED: RemoteAccessPause = { ...ON, paused: true, changedAt: "2026-12-24T10:12:00.000Z", changedBy: "Arun Kumar" };
const SINCE = new Date(PAUSED.changedAt!).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

beforeEach(() => {
  generation++;
  role = "platform_owner";
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
async function open(answer: RemoteAccessPause | Error) {
  if (answer instanceof Error) api.remoteAccessPause.mockRejectedValue(answer); else api.remoteAccessPause.mockResolvedValue(answer);
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const root = createRoot(parent);
  onTestFinished(() => { act(() => root.unmount()); parent.remove(); });
  await act(async () => { root.render(createElement(RemoteAccessPauseRow, { surfaceActive: true })); });
  await settle();
  return { text: () => parent.textContent, button: () => parent.querySelector("button"), press: async () => { await act(async () => parent.querySelector("button")!.click()); await settle(); }, question };
}

/** The question before a pause, and its two answers. */
const question = {
  text: () => document.querySelector("[role=dialog]")?.textContent ?? null,
  answer: async (label: string) => { await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(button => button.textContent === label)!.click()); await settle(); },
};

it("asks first, and pauses nothing when the answer is no", async () => {
  const row = await open(ON);
  await row.press();
  expect(row.question.text()).toBe("Pause connections for everyone?Every connection between computers ends, and agents that somebody started from another computer stop. Nothing is removed.CancelPause for everyone");
  await row.question.answer("Cancel");
  expect([row.question.text(), row.text()]).toEqual([null, "Connections between computersPause for everyone"]);
  expect(api.setRemoteAccessPause).not.toHaveBeenCalled();
});

it("pauses for everyone and resumes, saying since when and by whom", async () => {
  const row = await open(ON);
  expect(row.text()).toBe("Connections between computersPause for everyone");
  api.setRemoteAccessPause.mockResolvedValueOnce(PAUSED).mockResolvedValueOnce({ ...PAUSED, paused: false });
  await row.press();
  await row.question.answer("Pause for everyone");
  expect(row.question.text()).toBeNull();
  expect(row.text()).toBe(`Connections between computersPaused since ${SINCE} by Arun Kumar.Resume`);
  await row.press();
  expect(row.text()).toBe("Connections between computersPause for everyone");
  expect(api.setRemoteAccessPause.mock.calls).toEqual([[true], [false]]);
});

it("keeps what holds when a press fails, and says so", async () => {
  api.setRemoteAccessPause.mockRejectedValue(new Error("offline"));
  const on = await open(ON);
  await on.press();
  await on.question.answer("Pause for everyone");
  expect(on.button()?.textContent).toBe("Pause for everyone");
  generation++;
  const paused = await open(PAUSED);
  await paused.press();
  expect(paused.button()?.textContent).toBe("Resume");
  expect(said.mock.calls).toEqual([["Couldn’t pause connections."], ["Couldn’t resume connections."]]);
});

it("offers no Resume for what only the server's own setting pauses", async () => {
  const row = await open({ ...ON, byServer: true });
  expect(row.text()).toBe("Connections between computersPaused in the server’s settings.");
  generation++;
  expect((await open({ ...PAUSED, byServer: true })).text()).toBe(`Connections between computersPaused since ${SINCE} by Arun Kumar, and in the server’s settings.Resume`);
});

it("is there for a platform owner alone, and only where Zeros connects computers", async () => {
  role = "developer";
  expect((await open(ON)).text()).toBe("");
  expect(api.remoteAccessPause).not.toHaveBeenCalled();
  role = "platform_owner";
  generation++;
  expect((await open(new ControlPlaneError(404, "not_found", "Not found"))).text()).toBe("");
});
