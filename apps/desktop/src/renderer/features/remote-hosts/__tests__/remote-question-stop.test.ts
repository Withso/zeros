// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ error: vi.fn(), info: vi.fn() }));
vi.mock("@/renderer/shared/ui/primitives/elements", async original => ({ ...await original<object>(), toast: toasts }));
import { RemoteRefusedError } from "../../../platform/bridge/remote-unavailable";
import { DOCK_CHAT, openDock, TURN } from "./dock-fixtures";
import { clickLater } from "../../agent/__tests__/after-the-wait";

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
  await act(async () => clickLater(inCard("Stop agent")!));
  expect(card()).toBeNull();
  await act(async () => done());
  expect(card()).toBeNull();
  expect(stop).toHaveBeenCalledExactlyOnceWith(DOCK_CHAT);
  expect(answer).not.toHaveBeenCalled();
});

it("brings the question back when that computer couldn't be told to stop", async () => {
  await open(TURN);
  vi.spyOn(dock.bridge.queues, "stop").mockRejectedValue(new RemoteRefusedError("not-available"));
  await act(async () => clickLater(inCard("Stop agent")!));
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
    await act(async () => clickLater(inCard(name)!));
  }
  expect(stop).not.toHaveBeenCalled();
  expect(answer).not.toHaveBeenCalled();
  await dock.connection(true);
  await act(async () => clickLater(inCard("Skip and let the agent decide")!));
  expect(answer.mock.calls.map(call => call[2])).toEqual([{ text: "" }]);
  expect(stop).not.toHaveBeenCalled();
});

it("closes the question as before while the box has no Stop", async () => {
  await open(null);
  expect(inCard("Stop agent")).toBeNull();
  await act(async () => clickLater(inCard("Dismiss (agent proceeds with its default)")!));
  expect(answer.mock.calls.map(call => call[2])).toEqual([{ text: "" }]);
});

async function pickAndOpenNote(several = false) {
  dock = await openDock({ queue: { turnId: TURN }, commands: { answer } });
  await dock.event({ kind: "question", requestId: "88888888-8888-4888-8888-888888888888", resolverEpoch: 1,
    expiresAt: Date.now() + 60_000, prompt: "Database?", questions: [
      { prompt: "Database?", choices: [{ label: "Postgres" }], several, other: true },
    ] });
  await act(async () => card()!.querySelector<HTMLButtonElement>("[data-question-option]")!.click());
  await act(async () => card()!.querySelector<HTMLButtonElement>("[data-question-other] button")!.click());
  const write = (value: string) => act(async () => {
    const field = card()!.querySelector("textarea")!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return write;
}
const submit = () => act(async () => clickLater(inCard("Submit answer")!));

it("lets a multi-select note use the whole text limit", async () => {
  const write = await pickAndOpenNote(true);
  const text = "x".repeat(4096);
  await write(text + "x");
  await submit();
  expect(answer).not.toHaveBeenCalled();
  await write(text);
  await submit();
  expect(answer.mock.calls[0]?.[2]).toEqual({ answers: [{ choices: [0], text }] });
});

it.each(["Skip and let the agent decide", "Stop agent"])("keeps both parts when %s fails", async action => {
  const write = await pickAndOpenNote();
  await write("only for new tables");
  let fail!: () => void;
  const pending = new Promise<never>((_, reject) => { fail = () => reject(new RemoteRefusedError("not-available")); });
  if (action === "Stop agent") vi.spyOn(dock.bridge.queues, "stop").mockReturnValueOnce(pending);
  else answer.mockReturnValueOnce(pending);
  await act(async () => clickLater(inCard(action)!));
  await act(async () => fail());
  await dock.settle();
  expect(card()?.querySelector("textarea")?.value).toBe("only for new tables");
  expect(card()?.textContent).toContain("Add a note…");
  await submit();
  expect(answer.mock.calls.at(-1)?.[2]).toEqual({ answers: [{ choices: [0], text: "only for new tables" }] });
});

it("checks the whole answer before sending and keeps the card intact for retry", async () => {
  const write = await pickAndOpenNote();
  await write("x".repeat(4087));
  await submit();
  expect(answer).not.toHaveBeenCalled();
  expect(toasts.error).toHaveBeenCalledWith("Couldn't send your answer", expect.objectContaining({ description: "Keep it under 4,096 characters." }));
  await write("only for new tables");
  let fail!: () => void;
  answer.mockImplementationOnce(() => new Promise(resolve => { fail = () => resolve({ ok: false }); }));
  await submit();
  await submit();
  expect(answer).toHaveBeenCalledOnce();
  expect(card()?.closest("[inert]")).toBeTruthy();
  await act(async () => fail());
  expect(card()?.closest("[inert]")).toBeNull();
  expect(card()?.querySelector("textarea")?.value).toBe("only for new tables");
  expect(card()?.textContent).toContain("Add a note…");
  await submit();
  expect(answer.mock.calls.map(call => call[2])).toEqual(Array(2).fill({ answers: [{ choices: [0], text: "only for new tables" }] }));
});
