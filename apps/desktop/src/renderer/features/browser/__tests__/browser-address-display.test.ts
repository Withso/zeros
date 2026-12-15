import { describe, expect, it } from "vitest";

import { browserAddressParts } from "../browser-address-display";

describe("browserAddressParts", () => {
  it("drops the scheme and splits host from the rest", () => {
    expect(browserAddressParts("http://localhost:5173/login")).toEqual({
      host: "localhost:5173",
      path: "/login",
    });
    expect(browserAddressParts("https://staging.acme.dev/a/b?x=1#top")).toEqual({
      host: "staging.acme.dev",
      path: "/a/b?x=1#top",
    });
  });

  it("shows only the host for the site root", () => {
    expect(browserAddressParts("http://localhost:3000/")).toEqual({
      host: "localhost:3000",
      path: "",
    });
  });

  it("leaves other addresses as typed", () => {
    expect(browserAddressParts("")).toBeNull();
    expect(browserAddressParts("localhost:3000")).toBeNull();
    expect(browserAddressParts("about:blank")).toBeNull();
    expect(browserAddressParts("file:///tmp/a.html")).toBeNull();
    expect(browserAddressParts("http://user:pw@example.com/")).toBeNull();
  });
});
