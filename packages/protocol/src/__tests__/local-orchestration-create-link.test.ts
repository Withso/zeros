import { describe, expect, it } from "vitest";
import { formatCreateLink, parseCreateLink } from "../local-orchestration";

describe("Create links", () => {
  it.each(["zeros", "zeros-alpha", "zeros-dev"] as const)("round-trips a %s link", (scheme) => {
    const link = formatCreateLink(scheme, { repository: "Acme/web.app", branch: "feature/login-2" });
    expect(link).toBe(`${scheme}://create?repo=Acme%2Fweb.app&branch=feature%2Flogin-2`);
    expect(parseCreateLink(link)).toEqual({
      scheme,
      kind: "create",
      repository: "Acme/web.app",
      branch: "feature/login-2",
    });
  });

  it("reads an unencoded link a person or script writes, with or without a branch", () => {
    expect(parseCreateLink("zeros://create?repo=acme/web&branch=main")).toMatchObject({
      repository: "acme/web",
      branch: "main",
    });
    expect(parseCreateLink("zeros://create?repo=acme/web")).toMatchObject({ repository: "acme/web", branch: null });
    expect(formatCreateLink("zeros", { repository: "acme/web" })).toBe("zeros://create?repo=acme%2Fweb");
  });

  it.each([
    "zeros://create",
    "zeros://create?branch=main",
    "zeros://create?repo=",
    "zeros://create?repo=acme",
    "zeros://create?repo=acme/web/extra",
    "zeros://create?repo=-acme/web",
    "zeros://create?repo=acme/..",
    "zeros://create?repo=acme%20x/web",
    "zeros://create?repo=acme/web&repo=acme/other",
    "zeros://create?repo=acme/web&branch=main&branch=dev",
    "zeros://create?repo=acme/web&prompt=hi",
    "zeros://create?repo=acme/web&branch=",
    "zeros://create?repo=acme/web&branch=a..b",
    "zeros://create?repo=acme/web&branch=-x",
    "zeros://create?repo=acme/web&branch=refs/heads/main",
    "zeros://create?repo=acme/web&branch=a%20b",
    "zeros://create?repo=acme/web&branch=a~1",
    "zeros://create?repo=acme/web&branch=x.lock",
    "zeros://create?repo=acme/web&branch=x/",
    "zeros://create?repo=acme/web&branch=a@{1}",
    "zeros://create?repo=acme/web&branch=%0Amain",
    `zeros://create?repo=acme/web&branch=${"a".repeat(256)}`,
    "zeros://create/?repo=acme/web",
    "zeros://create/x?repo=acme/web",
    "zeros://create?repo=acme/web#x",
    "zeros://user@create?repo=acme/web",
    "zeros://create:44?repo=acme/web",
    "zeros-beta://create?repo=acme/web",
    "https://create?repo=acme/web",
    "zeros://open?repo=acme/web",
  ])("refuses %s", (url) => {
    expect(parseCreateLink(url)).toBeNull();
  });

  it("refuses to format an invalid target", () => {
    expect(() => formatCreateLink("zeros", { repository: "acme" })).toThrow();
    expect(() => formatCreateLink("zeros", { repository: "acme/web", branch: "a..b" })).toThrow();
    expect(() => formatCreateLink("zeros-beta" as "zeros", { repository: "acme/web" })).toThrow();
  });
});
