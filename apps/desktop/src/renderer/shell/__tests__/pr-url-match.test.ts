import { describe, it, expect } from "vitest";
import { isActivePrUrl, parsePrSearch, parsePrUrl } from "../pr/pr-url-match";

const PR_URL = "https://github.com/Acme/Widgets/pull/13";

describe("parsePrUrl", () => {
  it("parses a plain PR link", () => {
    expect(parsePrUrl(PR_URL)).toEqual({
      owner: "acme",
      repo: "widgets",
      number: 13,
    });
  });

  it("tolerates www., suffix paths, query, and hash", () => {
    for (const url of [
      "https://www.github.com/Acme/Widgets/pull/13",
      "https://github.com/Acme/Widgets/pull/13/files",
      "https://github.com/Acme/Widgets/pull/13/checks?check_run_id=9",
      "https://github.com/Acme/Widgets/pull/13#issuecomment-1",
      "https://github.com/Acme/Widgets/pull/13/",
    ]) {
      expect(parsePrUrl(url)?.number).toBe(13);
    }
  });

  it("rejects non-PR URLs", () => {
    for (const url of [
      "https://github.com/Acme/Widgets/issues/13",
      "https://github.com/Acme/Widgets",
      "https://gitlab.com/Acme/Widgets/pull/13",
      "https://github.com/Acme/Widgets/pull/abc",
      "not a url",
      "src/app/index.html",
    ]) {
      expect(parsePrUrl(url)).toBeNull();
    }
  });
});

describe("parsePrSearch", () => {
  it("reads a whole GitHub address or shorthand, ignoring case and surrounding spaces", () => {
    for (const query of [PR_URL + "/files?diff=split", PR_URL + "#issuecomment-1", "  ACME/widgets#13  "])
      expect(parsePrSearch(query)).toEqual({ owner: "acme", repo: "widgets", number: 13 });
  });

  it("accepts the same managed account name in a link and shorthand", () => {
    expect(parsePrSearch("team_org/widgets#13")).toEqual(parsePrUrl("https://github.com/team_org/widgets/pull/13"));
  });

  it("leaves other hosts, bare numbers and prose to text search", () => {
    for (const query of ["#13", "13", "see acme/widgets#13", "acme/widgets#13x", "a/b/c#13",
      PR_URL + "/files please", "https://git.example.com/acme/widgets/pull/13"])
      expect(parsePrSearch(query)).toBeNull();
  });
});

describe("isActivePrUrl", () => {
  it("matches the active PR (same repo + number), any casing/suffix", () => {
    expect(isActivePrUrl(PR_URL, PR_URL, 13)).toBe(true);
    expect(
      isActivePrUrl("https://github.com/acme/WIDGETS/pull/13/files", PR_URL, 13),
    ).toBe(true);
  });

  it("rejects a different PR number or repo", () => {
    expect(isActivePrUrl("https://github.com/Acme/Widgets/pull/14", PR_URL, 13)).toBe(false);
    expect(isActivePrUrl("https://github.com/acme/example/pull/13", PR_URL, 13)).toBe(false);
  });

  it("falls back to number-only matching when prUrl is not yet synced", () => {
    expect(isActivePrUrl(PR_URL, null, 13)).toBe(true);
    expect(isActivePrUrl(PR_URL, null, 12)).toBe(false);
  });
});
