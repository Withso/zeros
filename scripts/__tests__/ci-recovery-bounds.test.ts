import { describe, expect, it, vi } from "vitest";
import { createGitHubApi } from "../ci/recovery-api.mjs";
import { RecoveryController } from "../ci/recovery-controller.mjs";

const ancestor = "a".repeat(40);
const head = "b".repeat(40);

// GitHub lists changed files with patches only on the first compare page. A
// coalesced run spanning several merges made that page exceed the client's
// 2 MiB bound, which stopped every CI Recovery inspection.
function compareFetch(requests: string[]) {
  return async (input: string | URL | Request) => {
    const url = new URL(String(input));
    requests.push(url.pathname + url.search);
    const filesPage = url.searchParams.get("page") !== "2";
    const body = JSON.stringify({
      status: "ahead",
      base_commit: { sha: ancestor },
      merge_base_commit: { sha: ancestor },
      files: filesPage ? [{ patch: "x".repeat(2 * 1024 * 1024 + 1) }] : [],
    });
    return new Response(body, {
      headers: { "content-type": "application/json" },
    });
  };
}

describe("recovery response bounds", () => {
  // Every pull request ever opened was read, up to 1,020. The repository outgrew that, and each inspection stopped.
  it("reads open incidents and today's, however many pull requests there ever were", async () => {
    const signature = "c".repeat(64),
      requests: string[] = [];
    const incident = (number: number, state: string, created_at: string) => ({
      number,
      state,
      created_at,
      head: { ref: "ci-fix/" + signature },
      base: {},
      body: "",
    });
    const all = [
      ...Array.from({ length: 40 }, (_, i) => ({
        number: 5000 - i,
        state: "closed",
        created_at: "2026-10-07T00:10:00Z",
        head: { ref: "feature" },
      })),
      incident(4900, "closed", "2026-10-07T00:05:00Z"),
      ...Array.from({ length: 4000 }, (_, i) => ({
        number: 4800 - i,
        state: "closed",
        created_at: "2026-10-06T23:59:59Z",
        head: { ref: "feature" },
      })),
      incident(12, "open", "2026-08-01T00:00:00Z"),
      incident(11, "closed", "2026-08-01T00:00:00Z"),
    ];
    const readApi = {
      get: async (endpoint: string) => {
        requests.push(endpoint);
        const url = new URL("https://api.github.com" + endpoint),
          one = /\/pulls\/(\d+)$/.exec(url.pathname);
        if (one) return all.find((pull) => pull.number === Number(one[1]));
        const rows = all.filter(
          (pull) =>
            url.searchParams.get("state") === "all" || pull.state === "open",
        );
        const size = Number(url.searchParams.get("per_page")),
          page = Number(url.searchParams.get("page"));
        return rows.slice((page - 1) * size, page * size);
      },
    };
    const controller = new RecoveryController({
      readApi,
      now: new Date("2026-10-07T01:00:00Z"),
    });
    vi.spyOn(controller, "appAuthor").mockResolvedValue(null);
    const found = await controller.incidents({});
    expect(
      found.map((record: { number: number }) => record.number).sort(),
    ).toEqual([12, 4900]);
    expect(
      requests.filter((request) => request.includes("/pulls?")).length,
    ).toBeLessThan(6);
  });

  it("refuses a list of pull requests it can't date", async () => {
    const readApi = {
      get: async () => [
        {
          number: 1,
          state: "closed",
          created_at: "soon",
          head: { ref: "feature" },
        },
      ],
    };
    const controller = new RecoveryController({
      readApi,
      now: new Date("2026-10-07T01:00:00Z"),
    });
    await expect(controller.incidents({})).rejects.toThrow(
      "no writes are safe",
    );
  });

  it.each(["changed count", "short page", "duplicate", "invalid timestamp"])(
    "refuses incomplete reservation history: %s",
    async (fault) => {
      let page = 0;
      const readApi = {
        get: async () => {
          page++;
          const artifacts = Array.from(
            { length: fault === "short page" && page === 2 ? 99 : 100 },
            (_, i) => ({
              id: (page - 1) * 100 + i + 1,
              name: "unrelated-report",
              created_at: "2026-10-07T00:00:00Z",
            }),
          );
          if (page === 2 && fault === "duplicate") artifacts[0].id = 1;
          if (page === 2 && fault === "invalid timestamp")
            artifacts[0].created_at = "invalid";
          return {
            total_count: fault === "changed count" && page === 2 ? 201 : 200,
            artifacts,
          };
        },
      };
      const controller = new RecoveryController({
        readApi,
        now: new Date("2026-10-07T01:00:00Z"),
      });
      await expect(controller.reservations({})).rejects.toThrow(
        "no writes are safe",
      );
    },
  );

  it("fails closed when complete reservation discovery exceeds the time budget", async () => {
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValue(120_000);
    try {
      const controller = new RecoveryController({
        now: new Date("2026-10-07T01:00:00Z"),
        readApi: {
          get: async () => ({
            total_count: 200,
            artifacts: Array.from({ length: 100 }, (_, i) => ({
              id: i + 1,
              name: "unrelated",
              created_at: "2026-10-07T00:00:00Z",
            })),
          }),
        },
      });
      await expect(controller.reservations({})).rejects.toThrow("time budget");
    } finally {
      clock.mockRestore();
    }
  });

  it("reads ancestry from a compare page without file patches", async () => {
    const requests: string[] = [];
    const readApi = createGitHubApi({
      token: "fixture",
      fetchImpl: compareFetch(requests) as typeof fetch,
    });
    const controller = new RecoveryController({ readApi });
    await expect(controller.ancestor(ancestor, head)).resolves.toBe(true);
    expect(requests).toEqual([
      `/repos/Withso/zeros/compare/${ancestor}...${head}?per_page=1&page=2`,
    ]);
  });

  it("lists pull requests in pages that stay within the response bound", async () => {
    // A page of 100 full pull requests reached 2,288,850 bytes once
    // descriptions grew; incident discovery needs only number, head ref and date.
    const requests: string[] = [];
    const pull = (number: number) => ({
      number,
      head: { ref: "feature/" + number },
      created_at: "2026-10-07T00:00:00Z",
      body: "x".repeat(60_000),
    });
    const readApi = createGitHubApi({
      token: "fixture",
      fetchImpl: (async (input: string | URL | Request) => {
        const url = new URL(String(input));
        requests.push(url.pathname + url.search);
        const page = Number(url.searchParams.get("page"));
        const size = Number(url.searchParams.get("per_page"));
        const total = 65;
        const rows = Array.from(
          { length: Math.max(0, Math.min(size, total - (page - 1) * size)) },
          (_, index) => pull((page - 1) * size + index + 1),
        );
        return new Response(JSON.stringify(rows), {
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });
    const controller = new RecoveryController({
      readApi,
      now: new Date("2026-10-07T01:00:00Z"),
    });
    await expect(controller.incidents({})).resolves.toEqual([]);
    expect(requests).toEqual(
      ["state=open", "state=all&sort=created&direction=desc"].flatMap((list) =>
        [1, 2, 3].map(
          (page) =>
            `/repos/Withso/zeros/pulls?${list}&per_page=30&page=${page}`,
        ),
      ),
    );
  });
});
