// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";

const answer = vi.fn(async (..._args: unknown[]) => ({ ok: true }));
let dock: Awaited<ReturnType<typeof openDock>>;
const asks = () => dock.event({ kind: "question", requestId: "88888888-8888-4888-8888-888888888888", resolverEpoch: 1, expiresAt: Date.now() + 60_000, prompt: "Which port?" });
const card = () => dock.parent.querySelector("[data-question-card]");
const inCard = (name: string) => card()?.querySelector<HTMLButtonElement>(`[aria-label='${name}']`);
const open = async (turnId: string | null) => { dock = await openDock({ queue: { turnId }, commands: { answer } }); await asks(); };

beforeEach(() => { answer.mockClear(); toasts.error.mockClear(); });
afterEach(() => dock.close());

it("stops the turn on that computer with ×, once, and sends no answer that lets the agent go on", async () => {
  await open(TURN);
  let done!: () => void;
  const stop = vi.spyOn(dock.bridge.queues, "stop").mockImplementation(() => new Promise<void>(resolve => { done = resolve; }));
  await act(async () => inCard("Stop agent")!.click());
  expect(card()).toBeNull();
  await act(async () => done());
  expect(card()).toBeNull();
  expect(stop).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT);
  expect(answer).not.toHaveBeenCalled();
});

it("brings the question back when that computer couldn't be told to stop", async () => {
  await open(TURN);
  vi.spyOn(dock.bridge.queues, "stop").mockRejectedValue(new RemoteRefusedError("not-available"));
  await act(async () => inCard("Stop agent")!.click());
  await dock.settle();
  expect(toasts.error).toHaveBeenCalledOnce();
  expect(inCard("Stop agent")).toBeTruthy();
});

it("lets the agent go on with Skip, and can do neither while the computer is out of reach", async () => {
  await open(TURN);
  const stop = vi.spyOn(dock.bridge.queues, "stop").mockResolvedValue();
  await dock.connection(false, true);
  for (const name of ["Stop agent", "Skip and let the agent decide"]) {
    expect(inCard(name)!.getAttribute("aria-disabled")).toBe("true");
    await act(async () => inCard(name)!.click());
  }
  expect(stop).not.toHaveBeenCalled();
  expect(answer).not.toHaveBeenCalled();
  await dock.connection(true);
  await act(async () => inCard("Skip and let the agent decide")!.click());
  expect(answer.mock.calls.map(call => call[2])).toEqual([{ text: "" }]);
  expect(stop).not.toHaveBeenCalled();
});

it("closes the question as before while the box has no Stop", async () => {
  await open(null);
  expect(inCard("Stop agent")).toBeNull();
  await act(async () => inCard("Dismiss (agent proceeds with its default)")!.click());
  expect(answer.mock.calls.map(call => call[2])).toEqual([{ text: "" }]);
});
