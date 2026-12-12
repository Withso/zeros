import { describe, expect, it } from "vitest";

import {
  describeBrowserLoadFailure,
  nextIframeLoadFailure,
  type IframeLoadFailure,
} from "../browser-load-failure";

const LOCAL = "http://localhost:3000/";

describe("describeBrowserLoadFailure", () => {
  it("names a local server that refuses or drops the connection", () => {
    for (const errorCode of [-102, -101, -100, -324, -105]) {
      expect(describeBrowserLoadFailure({ url: LOCAL, errorCode })).toEqual({
        kind: "not-responding",
        title: "localhost:3000 isn’t responding",
        detail: "Start the dev server, then try again.",
      });
    }
    expect(
      describeBrowserLoadFailure({ url: "http://127.0.0.1:5173/app", errorCode: -102 })?.title,
    ).toBe("127.0.0.1:5173 isn’t responding");
  });

  it("names a slow local server, from Chromium or the load window", () => {
    expect(describeBrowserLoadFailure({ url: LOCAL, errorCode: -118 })).toMatchObject({
      kind: "timed-out",
      title: "localhost:3000 is taking too long",
      detail: "Check the server, then try again.",
    });
    expect(describeBrowserLoadFailure({ url: LOCAL, timedOut: true })?.kind).toBe(
      "timed-out",
    );
  });

  it("names a site whose address doesn't resolve", () => {
    expect(
      describeBrowserLoadFailure({ url: "https://acme.dev/", errorCode: -105 }),
    ).toEqual({
      kind: "not-found",
      title: "acme.dev can’t be found",
      detail: "Check the address, then try again.",
    });
  });

  it("names an untrusted certificate, offering Continue only on this Mac", () => {
    expect(describeBrowserLoadFailure({ url: "https://localhost:8443/", errorCode: -202 })).toEqual({
      kind: "certificate",
      title: "Can’t open localhost:8443 securely",
      detail: "Its certificate isn’t trusted.",
      localCertificate: { host: "localhost:8443" },
    });
    expect(
      describeBrowserLoadFailure({ url: "https://app.localhost/", errorCode: -201 })?.localCertificate,
    ).toEqual({ host: "app.localhost" });
    expect(
      describeBrowserLoadFailure({ url: "https://127.0.0.1:8443/", errorCode: -202 })?.localCertificate,
    ).toEqual({ host: "127.0.0.1:8443" });
    // A public site's certificate is never offered a way past it.
    const remote = describeBrowserLoadFailure({ url: "https://acme.dev/", errorCode: -202 });
    expect(remote?.kind).toBe("certificate");
    expect(remote?.localCertificate).toBeUndefined();
    expect(
      describeBrowserLoadFailure({ url: "https://localhost.acme.dev/", errorCode: -202 })?.localCertificate,
    ).toBeUndefined();
  });

  it("names going offline, for local and public pages", () => {
    for (const url of [LOCAL, "https://acme.dev/"]) {
      expect(describeBrowserLoadFailure({ url, errorCode: -106 })).toEqual({
        kind: "offline",
        title: "You’re offline",
        detail: "The page will reload when you’re back.",
      });
    }
  });

  it("gives the agent's blank page a plain state for anything else", () => {
    for (const failure of [
      { url: "https://acme.dev/", errorCode: -102 },
      { url: "https://acme.dev/", errorCode: -118 },
      { url: "https://acme.dev/", errorCode: -2 },
    ]) {
      expect(describeBrowserLoadFailure(failure, { fallback: true })).toEqual({
        kind: "failed",
        title: "acme.dev couldn’t load",
        detail: "Try again in a moment.",
      });
    }
    expect(describeBrowserLoadFailure({ url: "about:blank", errorCode: -2 }, { fallback: true })).toBeNull();
  });

  it("leaves other failures to their existing presentation", () => {
    expect(describeBrowserLoadFailure({ url: "https://acme.dev/", errorCode: -102 })).toBeNull();
    expect(describeBrowserLoadFailure({ url: "https://acme.dev/", timedOut: true })).toBeNull();
    expect(describeBrowserLoadFailure({ url: "about:blank", errorCode: -102 })).toBeNull();
    expect(describeBrowserLoadFailure(null)).toBeNull();
  });
});

describe("nextIframeLoadFailure", () => {
  const failed: IframeLoadFailure = { url: LOCAL, errorCode: -102 };

  it("keeps the failure while Chromium finishes its error page at the same URL", () => {
    let state = nextIframeLoadFailure(null, { type: "failed", url: LOCAL, errorCode: -102 });
    expect(state).toEqual(failed);
    state = nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: false });
    expect(state).toEqual(failed);
  });

  it("holds Try again until the attempt settles, then clears on success", () => {
    let state = nextIframeLoadFailure(failed, { type: "retry" });
    expect(state).toEqual({ ...failed, retrying: true });
    state = nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: true });
    expect(state?.retrying).toBe(true);
    expect(nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: false })).toBeNull();
  });

  it("shows the new failure when Try again fails again", () => {
    let state = nextIframeLoadFailure(failed, { type: "retry" });
    state = nextIframeLoadFailure(state, { type: "failed", url: LOCAL, errorCode: -102 });
    state = nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: false });
    expect(state).toEqual(failed);
  });

  it("returns from Trying again to the failure on Stop or a cancelled attempt", () => {
    const retrying = { ...failed, retrying: true };
    expect(nextIframeLoadFailure(retrying, { type: "stopped" })).toMatchObject({ ...failed, retrying: false });
    expect(
      nextIframeLoadFailure(retrying, { type: "navigated", url: LOCAL, loading: false, cancelled: true }),
    ).toEqual({ ...failed, retrying: false });
    expect(nextIframeLoadFailure(failed, { type: "stopped" })).toBe(failed);
  });

  it("lets a reload that Stop could not cancel still settle the failure", () => {
    // A frame's own stop can't cancel the reload main started for Try again.
    const stopped = nextIframeLoadFailure(
      nextIframeLoadFailure(failed, { type: "retry" }),
      { type: "stopped" },
    );
    expect(stopped?.retrying).toBe(false);
    expect(nextIframeLoadFailure(stopped, { type: "navigated", url: LOCAL, loading: false })).toBeNull();
    // The same reload failing again shows its failure, which the error page's
    // own report then keeps.
    let state = nextIframeLoadFailure(stopped, { type: "failed", url: LOCAL, errorCode: -102 });
    state = nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: false });
    expect(state).toEqual(failed);
  });

  it("keeps one failure that main reports on both of Electron's failure events", () => {
    const once = nextIframeLoadFailure(null, { type: "failed", url: LOCAL, errorCode: -102 });
    expect(nextIframeLoadFailure(once, { type: "failed", url: LOCAL, errorCode: -102 })).toBe(once);
    // Try again failing: did-fail-provisional-load's failure arrives before
    // the picker's terminal URL report, so the state never drops in between.
    let state = nextIframeLoadFailure(once, { type: "retry" });
    state = nextIframeLoadFailure(state, { type: "failed", url: LOCAL, errorCode: -102 });
    expect(state).toEqual(failed);
    state = nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: false });
    state = nextIframeLoadFailure(state, { type: "failed", url: LOCAL, errorCode: -102 });
    state = nextIframeLoadFailure(state, { type: "navigated", url: LOCAL, loading: false });
    expect(state).toEqual(failed);
  });

  it("clears when the frame moves to another address", () => {
    expect(nextIframeLoadFailure(failed, { type: "navigate" })).toBeNull();
    expect(
      nextIframeLoadFailure(failed, { type: "navigated", url: "http://localhost:3000/other", loading: true }),
    ).toBeNull();
    expect(
      nextIframeLoadFailure(failed, { type: "navigated", url: "https://acme.dev/", loading: false }),
    ).toBeNull();
  });

  it("clears a timeout when the slow page finally loads", () => {
    const timedOut = nextIframeLoadFailure(null, { type: "timed-out", url: LOCAL });
    expect(timedOut).toEqual({ url: LOCAL, timedOut: true });
    expect(nextIframeLoadFailure(timedOut, { type: "navigated", url: LOCAL, loading: false })).toBeNull();
    expect(nextIframeLoadFailure(null, { type: "timed-out", url: "" })).toBeNull();
  });
});
