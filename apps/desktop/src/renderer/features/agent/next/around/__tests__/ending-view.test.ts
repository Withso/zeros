// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FrameHost, FrameProvider } from "../../look";
import { EndingView, type EndingWays } from "../ending-view";
import { conversationLost, stopWords, type FailureWords, type PastWords } from "../failure-words";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const ends: (() => void)[] = [];
afterEach(() => { for (const end of ends.splice(0)) end(); });

function show(words: FailureWords | PastWords, { last = true, ways = {}, box = true }: { last?: boolean; ways?: EndingWays; box?: boolean } = {}) {
  const host = document.body.appendChild(document.createElement("div")), root = createRoot(host);
  ends.push(() => { act(() => root.unmount()); host.remove(); });
  const parts: ReactNode[] = [box && createElement(FrameHost, { key: "box", children: createElement("textarea") }), createElement(EndingView, { key: "end", id: "t1", words, ways, last })];
  act(() => root.render(createElement(FrameProvider, null, parts)));
  const buttons = () => [...host.querySelectorAll("button")].map((each) => each.textContent);
  return { text: () => host.textContent, buttons, press: (label: string) => act(async () => [...host.querySelectorAll("button")].find((each) => each.textContent === label)!.click()) };
}
const again = () => {}, CUT = stopWords("max_tokens", undefined)!;

describe("the end of an answer", () => {
  it.each(["cancelled", "blocking_limit"])("has no button behind what only happened: %s", (stop) => {
    expect(show(stopWords(stop, undefined)!, { ways: { again } }).buttons()).toEqual([]);
  });
  it("has none behind a command that ran", () => expect(show({ title: "Ran /init" }, { ways: { again } }).buttons()).toEqual([]));
  it("stands above the box with what solves it", () => {
    const shown = show(CUT, { ways: { again, continue: again } });
    expect([shown.text(), shown.buttons()]).toEqual(["Answer cut offContinue", ["Continue"]]);
  });
  it("is one line with its way where there is no box", () => expect(show(CUT, { ways: { again }, box: false }).buttons()).toEqual(["Try again"]));
  it("offers it once more also later, for a message that is kept", () => expect(show(conversationLost("claude"), { last: false, ways: { again } }).buttons()).toEqual(["Try again"]));
  it("leaves out a button that could do nothing", () => expect(show(CUT, { ways: {} }).buttons()).toEqual([]));
  it("says in its place why a button didn't work, and can be pressed again", async () => {
    const go = vi.fn().mockRejectedValueOnce(new Error("The workspace is gone.")).mockResolvedValue(undefined), shown = show(CUT, { ways: { continue: go } });
    await shown.press("Continue");
    expect(shown.buttons()).toEqual(["Details", "Continue"]);
    expect(shown.text()).toContain("Not sent");
    await shown.press("Details");
    expect(shown.text()).toContain("The workspace is gone.");
    await shown.press("Continue");
    expect([go.mock.calls.length, shown.text()]).toEqual([2, "Answer cut offContinue"]);
  });
});
