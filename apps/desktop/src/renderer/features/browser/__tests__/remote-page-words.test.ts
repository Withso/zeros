import { describe, expect, it } from "vitest";
import { REMOTE_AUTHORITY_REFUSALS } from "@zeros/protocol/remote-authority";
import type { PageReason, RemotePageState } from "../../../../../shared/remote-pages";
import { insteadOfPage, offlineWords, rightWords, type PageComputer } from "../remote-page-words";

const studio: PageComputer = { name: "studio-linux", reach: "here" };
const page = (change: Partial<RemotePageState> = {}): RemotePageState => ({
  tab: "t", url: "http://localhost:5173/cart", title: "Your cart", favicon: null, loading: false, arriving: false, stands: true, back: false, forward: false, failed: null, refused: null, stopped: false, holds: false, signIn: null, loaded: 1, ...change,
});
const refused = (why: PageReason, until?: number) => insteadOfPage(page({ stands: false, refused: { why, ...(until !== undefined && { until }) } }), studio);
const OFFLINE = { why: "offline", words: "studio-linux is offline. The page loads again when it’s back." };

describe("what stands in place of a page of another computer", () => {
  it("is nothing while the page is there, and nothing yet while it comes", () => {
    expect(insteadOfPage(page(), studio)).toBeNull();
    // Another address is on its way: the page stays until then.
    expect(insteadOfPage(page({ loading: true, arriving: true }), studio)).toBeNull();
    expect(insteadOfPage(page({ loading: true, arriving: true, stands: false }), studio)).toBe("nothing");
  });

  it("says why there is none, in one line", () => {
    const right = { why: "right", words: "You need a full terminal on studio-linux to open its pages." };
    expect([refused("full-terminal-required"), refused("capability-not-granted")]).toEqual([right, right]);
    // The sentence that Run shows there.
    expect(refused("isolation-unavailable")).toEqual({ why: "right", words: REMOTE_AUTHORITY_REFUSALS["isolation-unavailable"] });
    expect(refused("paused", new Date(2026, 11, 30, 2, 0).getTime())).toEqual({ why: "paused", words: expect.stringMatching(/^Previews are paused until 2:00\sAM\. Chats go on\.$/) });
    const address = { why: "address", words: "This address can’t be opened here." };
    expect([refused("address"), refused("not-allowed")]).toEqual([address, address]);
    expect(refused("unavailable")).toEqual({ why: "unavailable", words: "Previews aren’t available on other computers yet" });
  });

  it("is Local's card for a server that doesn't answer or isn't trusted", () => {
    const failed = (code: number, url = "http://localhost:5173/") => insteadOfPage(page({ url, stands: false, failed: code }), studio);
    expect(failed(-102)).toMatchObject({ failure: { title: "localhost:5173 isn’t responding" } });
    expect(failed(-202, "https://localhost:5173/")).toMatchObject({ failure: { kind: "certificate" } });
    expect(failed(-7)).toMatchObject({ failure: { title: "localhost:5173 is taking too long" } });
  });

  it("keeps the page while the connection comes back, and only then speaks of a server", () => {
    const soon = { ...studio, reach: "soon" as const };
    expect(insteadOfPage(page(), soon)).toBeNull();
    expect(insteadOfPage(page({ stands: false, failed: -102 }), soon)).toBe("nothing");
    expect(refused("offline")).toBe("nothing");
  });

  it("says that the computer is offline in place of its pages, but leaves a public site alone", () => {
    const away = { ...studio, reach: "away" as const }, site = page({ url: "https://docs.example/" });
    expect(insteadOfPage(page(), away)).toEqual(OFFLINE);
    expect(insteadOfPage(page({ stands: false, failed: -102 }), away)).toEqual(OFFLINE);
    expect(insteadOfPage(site, away)).toBeNull();
    expect(insteadOfPage({ ...site, stands: false }, away)).toEqual(OFFLINE);
    // Nor does one that the person stopped, by itself. The rest it says goes on being true.
    const stopped = page({ stands: false, stopped: true });
    expect([insteadOfPage(stopped, away), insteadOfPage(stopped, { ...away, paused: true })]).toEqual([{ why: "offline", words: "studio-linux is offline." }, { why: "offline", words: offlineWords({ ...away, paused: true }, false) }]);
    // The start page has no page that could load again.
    expect(offlineWords(away, false)).toBe("studio-linux is offline.");
  });

  it("knows another computer's sentence only by its reason, and never shows the reason itself", () => {
    for (const why of ["not-a-member", "no-workspace"]) expect(rightWords(why, "studio-linux")).not.toContain(why);
  });
});
