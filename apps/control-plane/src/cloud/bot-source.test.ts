import { describe, expect, it, vi } from "vitest";
import { CloudGithubHttp } from "./github-http.js";
import { readBotSource } from "./bot-source.js";

const revision = "a".repeat(40), sha = "b".repeat(40);
const repo = { repository: "example/project", repositoryId: "42", defaultBranch: "release/dev" };
const query = { kind: "files", projectId: "33333333-3333-4333-8333-333333333333", repository: repo.repository } as const;
function fixture(text = "one\ntwo") {
  const responses = [
    { id: 42, name: "project", owner: { login: "example" }, default_branch: "main", private: true, archived: false },
    { object: { type: "commit", sha: revision } },
    { truncated: false, tree: [
      ...["src/file.ts", ".env", "id_rsa", "config/token.pem", ".github/key"].map(path => ({ path, mode: "100644", sha, size: 6 })),
      { path: "link", mode: "120000", sha, size: 6 },
    ] },
    { encoding: "base64", sha, content: Buffer.from(text).toString("base64") },
  ];
  const fetch = vi.fn(async (_url: string | URL | Request) => Response.json(responses.shift()));
  return { fetch, http: new CloudGithubHttp({ token: "test", apiBaseUrl: "https://example.test", assertCurrent: async () => {}, fetch }) };
}
describe("Bot source snapshots", () => {
  it("only lists regular committed files at the configured branch", async () => {
    const { fetch, http } = fixture();
    expect(await readBotSource(http, repo, query)).toEqual({ repository: repo.repository, revision, paths: ["src/file.ts"], total: 1 });
    expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/repositories/42", "/repos/example/project/git/ref/heads/release/dev", "/repos/example/project/git/trees/" + revision,
    ]);
  });
  it("can inspect a large tree without raising the limit for other GitHub responses", async () => {
    const padding = "x".repeat(2 * 1024 * 1024);
    const { http, fetch } = fixture();
    fetch.mockResolvedValueOnce(Response.json({ id: 42, name: "project", owner: { login: "example" },
      default_branch: "main", private: true, archived: false }))
      .mockResolvedValueOnce(Response.json({ truncated: false, tree: [{ path: "src/file.ts", mode: "100644", sha, url: padding }] }))
      .mockResolvedValueOnce(Response.json({ padding }));
    expect(await readBotSource(http, repo, query, revision)).toMatchObject({ paths: ["src/file.ts"] });
    await expect(http.request("/repos/example/project")).rejects.toMatchObject({ status: 413 });
  });

  it("uses the listed object ID for the blob and returns a bounded line range", async () => {
    const { fetch, http } = fixture();
    expect(await readBotSource(http, repo, { ...query, kind: "read", path: "src/file.ts", line: 2 })).toMatchObject({ text: "two", line: 2, totalLines: 2, revision });
    expect(String(fetch.mock.lastCall?.[0])).toMatch("/git/blobs/" + sha);
  });
  it("applies the same filtering before pagination as the worker's local reader", async () => {
    const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../packages/protocol/src/", import.meta.url);
    const { redactLogSecrets } = await import(new URL("scrub.ts", root).href);
    const text = ['{"token":', '"example-value",', '"email":"agent@example.test"}'].join("\n");
    const { http } = fixture(text);
    const result = await readBotSource(http, repo, { ...query, kind: "read", path: "src/file.ts", line: 2 });
    const expected = redactLogSecrets(text).split("\n").slice(1).join("\n");
    expect(result).toMatchObject({ text: expected, line: 2, totalLines: 3 });
    expect(expected).not.toContain("example-value");
  });

  it.each(["link", ".env", "../elsewhere"])("rejects %s before any blob request", async path => {
    const { fetch, http } = fixture();
    await expect(readBotSource(http, repo, { ...query, kind: "read", path })).rejects.toBeDefined();
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
  });
});
