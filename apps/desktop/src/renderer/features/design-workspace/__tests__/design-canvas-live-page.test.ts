import { describe, expect, it } from "vitest";

import { designLivePageAddress, designLivePageProblem } from "../design-canvas-live-page";

describe("designLivePageAddress", () => {
  it("shows host and path without the scheme or query", () => {
    expect(designLivePageAddress("http://localhost:5173/")).toBe("localhost:5173/");
    expect(designLivePageAddress("http://127.0.0.1:3000/settings?tab=1#top")).toBe("127.0.0.1:3000/settings");
  });

  it("keeps an address it cannot read as typed", () => {
    expect(designLivePageAddress("not a url")).toBe("not a url");
  });
});

describe("designLivePageProblem", () => {
  it("is null while the page loads fine", () => {
    expect(designLivePageProblem(null)).toBeNull();
    expect(designLivePageProblem(undefined)).toBeNull();
  });

  it("says nothing is running when the local server refuses the connection", () => {
    expect(designLivePageProblem({ url: "http://localhost:5173/", errorCode: -102 })).toEqual({
      title: "Nothing is running at localhost:5173",
      detail: "Start the dev server, then try again.",
    });
  });

  it("says the server is slow when the load times out", () => {
    expect(designLivePageProblem({ url: "http://localhost:5173/", timedOut: true })).toEqual({
      title: "localhost:5173 is taking too long",
      detail: "Check the server, then try again.",
    });
  });

  it("falls back to a plain failure for other errors", () => {
    expect(designLivePageProblem({ url: "http://localhost:5173/", errorCode: -999 })?.title).toBe("localhost:5173 couldn’t load");
  });
});
