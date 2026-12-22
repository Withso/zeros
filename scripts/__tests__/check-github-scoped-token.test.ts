import { execFile } from "node:child_process";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const servers: http.Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) { server.close(); server.closeAllConnections(); } });

type Answer = { status: number; headers?: Record<string, string>; body?: unknown };
/** GitHub, where the limited token is `scoped` and the person's own is `person`. */
async function check(other: (who: "person" | "scoped") => Answer) {
  let revoked = false;
  const server = http.createServer((request, response) => {
    const who = request.headers.authorization === "Bearer person" ? "person" as const : "scoped" as const;
    const answer: Answer = request.url === "/repos/org/other" ? other(who)
      : request.url?.endsWith("/token/scoped") ? { status: 200, body: { token: "scoped", expires_at: null } }
      : request.method === "DELETE" ? { status: 204 } : request.url === "/repos/org/web" ? { status: revoked && who === "scoped" ? 401 : 200, body: {} } : { status: 401 };
    revoked ||= request.method === "DELETE";
    response.writeHead(answer.status, answer.headers).end(answer.body === undefined ? undefined : JSON.stringify(answer.body));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const output = await new Promise<string>(resolve => execFile(process.execPath, [path.resolve(__dirname, "../check-github-scoped-token.mjs")], {
    env: { PATH: process.env.PATH, GITHUB_APP_CLIENT_ID: "app", GITHUB_APP_CLIENT_SECRET: "app-secret", GITHUB_USER_TOKEN: "person",
      GITHUB_REPOSITORY: "org/web", GITHUB_OTHER: "org/other", GITHUB_API_URL: origin, GITHUB_WEB_URL: origin },
  }, (_error, stdout) => resolve(stdout)));
  return JSON.parse(output) as { ok: boolean; failed?: string; readsAnotherRepository?: boolean };
}

describe("the check of a one-repository token", () => {
  it.each<[string, Answer]>([
    ["an outage", { status: 503 }],
    ["a server error", { status: 500 }],
    ["too many requests", { status: 429 }],
    ["the hourly limit", { status: 403, headers: { "x-ratelimit-remaining": "0" } }],
    ["a second limit that says when to come back", { status: 403, headers: { "retry-after": "60" } }],
    ["a second limit that only says so", { status: 403, body: { message: "You have exceeded a secondary rate limit" } }],
  ])("stops at %s instead of calling the token limited", async (_name, answer) => {
    const report = await check(who => who === "person" ? { status: 200 } : answer);
    expect(report.failed).toContain("can't tell");
    expect(report.readsAnotherRepository).toBeUndefined();
    expect(report.ok).toBeFalsy();
  });

  it.each([404, 403])("counts %i as no access", async status => {
    expect(await check(who => who === "person" ? { status: 200 } : { status, body: { message: "Not accessible" } })).toMatchObject({ readsAnotherRepository: false });
  });

  it("stops when the person can't read the other repository either", async () => {
    const report = await check(() => ({ status: 404 }));
    expect(report.failed).toContain("GITHUB_OTHER");
    expect(report.readsAnotherRepository).toBeUndefined();
  });
});
