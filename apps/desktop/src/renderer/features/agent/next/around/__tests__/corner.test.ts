// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sayInCorner } from "../corner";

const mocks = vi.hoisted(() => ({ next: true, custom: vi.fn(), dismiss: vi.fn() }));
vi.mock("sonner", () => ({ toast: { custom: mocks.custom, dismiss: mocks.dismiss }, Toaster: () => null, useSonner: () => ({ toasts: [] }) }));
vi.mock("../../../../settings/internal-features", () => ({ isInternalFeatureActive: () => mocks.next }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ends: (() => void)[] = [];
beforeEach(() => { mocks.next = true; mocks.custom.mockReset().mockReturnValue("t1"); mocks.dismiss.mockReset(); });
afterEach(() => { for (const end of ends.splice(0)) end(); });
function shown() {
  const [draw, options] = mocks.custom.mock.calls.at(-1)! as [(id: string) => ReactElement, { id?: string; duration: number }];
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  ends.push(() => { act(() => root.unmount()); host.remove(); });
  act(() => root.render(draw("t1")));
  return { text: host.textContent, options, press: (label: string) => act(() => [...host.querySelectorAll("button")].find((each) => each.textContent === label || each.getAttribute("aria-label") === label)!.click()) };
}

it("is today's with the switch off", () => {
  mocks.next = false;
  const today = vi.fn();
  sayInCorner({ title: "Finder didn’t open", red: true }, today);
  expect(today).toHaveBeenCalledOnce();
  expect(mocks.custom).not.toHaveBeenCalled();
});
it("is one line with its button and a cross, and goes after a press", () => {
  const today = vi.fn(), undo = vi.fn();
  sayInCorner({ id: "account", agent: "claude", title: "Switched to robin@acme.test", more: "For every chat", also: { label: "Undo", onClick: undo } }, today);
  const { text, options, press } = shown();
  expect(today).not.toHaveBeenCalled();
  expect(text).toContain("Switched to robin@acme.testFor every chatUndo");
  expect(options).toMatchObject({ id: "account", duration: 8000 });
  press("Undo");
  expect(undo).toHaveBeenCalledOnce();
  expect(mocks.dismiss).toHaveBeenCalledWith("t1");
  press("Close");
  expect(mocks.dismiss).toHaveBeenCalledTimes(2);
});
it("keeps a program's own words behind Details", () => {
  sayInCorner({ red: true, title: "Page didn’t open", details: "No application is registered" });
  const { text, press } = shown();
  expect(text).not.toContain("registered");
  press("Details");
});
