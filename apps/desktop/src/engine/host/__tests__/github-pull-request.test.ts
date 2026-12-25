import { expect, it, vi } from "vitest";
import { openPullRequest } from "../github-pull-request";

const asked = { head: "fix/log-in", base: "main", title: "Fix the login", body: "Why.", draft: false };
const PULLS = "https://api.github.com/repos/me/web/pulls";
/** GitHub, answering one call after the other. */
function github(...answers: ([number, unknown?, Record<string, string>?] | Error)[]) {
  const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => {
    const answer = answers.shift();
    if (!answer) throw new Error("not asked for");
    if (answer instanceof Error) throw answer;
    return new Response(answer[1] === undefined ? null : JSON.stringify(answer[1]), { status: answer[0], headers: answer[2] });
  });
  return { fetcher, open: () => openPullRequest("ghu_own", "me/web", asked, fetcher), left: () => answers.length };
}
const opened = (number: number, existing: boolean) => ({ state: "pull-request", number, url: `https://github.com/me/web/pull/${number}`, existing });
const lost = new Error("no answer"), WAIT = { "x-ratelimit-remaining": "0" };

it("opens it with this access, for exactly these words", async () => {
  const f = github([200, []], [201, { number: 12, title: "x".repeat(200_000) }]);
  expect(await f.open()).toEqual(opened(12, false));
  const [[find], [url, init]] = f.fetcher.mock.calls as [[string], [string, RequestInit]];
  expect(find).toBe(`${PULLS}?state=open&per_page=1&head=me%3Afix%2Flog-in`);
  expect([url, init.method, JSON.parse(init.body as string), init.redirect]).toEqual([PULLS, "POST", asked, "manual"]);
  for (const [, { headers }] of f.fetcher.mock.calls as unknown as [string, RequestInit][]) expect(headers).toMatchObject({ authorization: "Bearer ghu_own" });
});

it.each([
  ["this branch has one already", [[200, [{ number: 7 }]]], opened(7, true)],
  ["the access doesn't reach the repository", [[404, {}]], { state: "refused", reason: "repository-refused" }],
  ["the repository has another name now", [[301, {}]], { state: "refused", reason: "repository-refused" }],
  ["there is nothing to open", [[200, []], [422, { errors: [{ message: "No commits between main and fix/log-in" }] }]], { state: "refused", reason: "pull-request-empty" }],
  ["GitHub refuses it", [[200, []], [422, { message: "base invalid" }], [200, []]], { state: "refused", reason: "pull-request-refused" }],
  ["the App may not open one", [[200, []], [403, {}]], { state: "refused", reason: "pull-request-refused" }],
  ["somebody opened it at the same moment", [[200, []], [422, { message: "exists" }], [200, [{ number: 8 }]]], opened(8, true)],
  ["its answer was lost, and it is open", [[200, []], lost, [200, [{ number: 9 }]]], opened(9, false)],
  ["its answer was lost, and it isn't", [[200, []], lost, [200, []]], null],
  ["GitHub has a fault", [[200, []], [502, {}], [200, []]], null],
  ["GitHub can't be reached", [lost], null],
  ["GitHub asks to wait", [[403, {}, WAIT]], null],
  ["GitHub asks to wait before the second call", [[200, []], [403, {}, { "retry-after": "60" }], [200, []]], null],
  ["the access has ended", [[401, {}]], null],
  ["the answer isn't one", [[200, { number: 1 }]], null],
] as const)("answers right when %s", async (_, answers, result) => {
  const f = github(...(answers as unknown as Parameters<typeof github>));
  expect(await f.open()).toEqual(result);
  expect(f.left()).toBe(0);
});
