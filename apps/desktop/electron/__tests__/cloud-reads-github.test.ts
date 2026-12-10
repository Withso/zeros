import { afterEach, describe, expect, it, vi } from "vitest";
import type { DirectGithubPrReadParams } from "@zeros/protocol/cloud-v2-reads";
import { NativeCommandError } from "@zeros/protocol/native-error";
import { provideDirectGithub, readCloudPrStatus, recordCloudPrHop, type CloudPrStatusReply } from "../cloud-reads/github";

const ORG = "11111111-1111-4111-8111-111111111111", W = "22222222-2222-4222-8222-222222222222";
const expected = { repositoryId: "42", branch: "feature/a" };
const args = (extra: Record<string, unknown> = {}) => ({ organizationId: ORG, workspaceId: W, prNumber: 7, expected,
  hint: { connection: "c", checkout: "1:2", generation: "a".repeat(64) }, ...extra });
const target = { repository: "acme/app", repositoryId: "42", branch: "feature/a", baseBranch: "main", headSha: "a".repeat(40) };
const pull = { number: 7, baseRepositoryId: "42", headRepositoryId: "42", headBranch: "feature/a" };
const vm = { pr: { number: 7, via: "vm" }, checks: { checks: [], via: "vm" }, commits: [{ sha: "vm" }], timeline: [{ via: "vm" }] };
/** This Mac's own read: its inline review carries the connection generation it verified, which guards Review's writes. */
const onMac = { pr: { number: 7, via: "mac" }, checks: { checks: [], via: "mac" }, commits: [{ sha: "mac" }], timeline: [{ via: "mac" }],
  inline: { threads: [], connectionGeneration: "b".repeat(64) } };

let withdraw: (() => void) | undefined;
function source(result: unknown) {
  const github = vi.fn(async (_workspaceId: string, _params: DirectGithubPrReadParams) => result === null ? null : { result });
  withdraw = provideDirectGithub({ github });
  return github;
}
/** The earlier path: answers each asked part from this Mac's own read. */
const answerOnMac = (asked: { parts?: string[] }): CloudPrStatusReply => {
  const reply: CloudPrStatusReply = { declined: [] };
  for (const part of asked.parts ?? ["status"]) {
    if (part === "status") { reply.pr = onMac.pr; reply.checks = onMac.checks; }
    else reply[part as "commits" | "timeline" | "inline"] = onMac[part as "commits" | "timeline" | "inline"];
  }
  return reply;
};
const before = (reply: (args: { parts?: string[] }) => CloudPrStatusReply = answerOnMac) =>
  vi.fn(async (asked: unknown) => reply(asked as { parts?: string[] }));

afterEach(() => { withdraw?.(); withdraw = undefined; });

describe("readCloudPrStatus", () => {
  it("without read sockets, every read goes the way it did before, unchanged", async () => {
    const mac = before();
    await readCloudPrStatus(args(), mac);
    expect(mac).toHaveBeenCalledWith(args());
  });

  it("the VM answers every asked part: nothing else is read", async () => {
    const github = source({ target, pull, ...vm, declined: [] });
    const mac = before();
    const reply = await readCloudPrStatus(args({ parts: ["status", "commits", "timeline"] }), mac);
    expect(github).toHaveBeenCalledWith(W, { prNumber: 7, parts: ["status", "commits", "timeline"], expected });
    expect(reply).toEqual({ declined: [], pr: vm.pr, checks: vm.checks, commits: vm.commits, timeline: vm.timeline });
    expect(mac).not.toHaveBeenCalled();
  });

  it("the status alone, as the renderer asks it without parts", async () => {
    const github = source({ target, pull, pr: vm.pr, checks: vm.checks, declined: [] });
    const reply = await readCloudPrStatus(args(), before());
    expect(github).toHaveBeenCalledWith(W, { prNumber: 7, parts: ["status"], expected });
    expect(reply).toEqual({ declined: [], pr: vm.pr, checks: vm.checks });
  });

  it("inline reviews are never asked of the VM: they keep the earlier path's connection generation, which guards writes", async () => {
    const github = source({ target, pull, ...vm, inline: { threads: [] }, declined: [] });
    const mac = before();
    const reply = await readCloudPrStatus(args({ parts: ["status", "inline"] }), mac);
    expect(github).toHaveBeenCalledWith(W, { prNumber: 7, parts: ["status"], expected });
    expect(mac).toHaveBeenCalledWith(expect.objectContaining({ parts: ["inline"] }));
    expect(reply).toEqual({ declined: [], pr: vm.pr, checks: vm.checks, inline: onMac.inline });
    expect((reply.inline as { connectionGeneration?: string }).connectionGeneration).toBe("b".repeat(64));
    // Inline alone does not touch the VM.
    github.mockClear();
    await readCloudPrStatus(args({ parts: ["inline"] }), before());
    expect(github).not.toHaveBeenCalled();
  });

  it("a part the VM declines, or answers in another shape, is read the way it was before, in request order", async () => {
    source({ target, pull, ...vm, commits: "not a list", declined: ["timeline"] });
    const mac = before();
    const reply = await readCloudPrStatus(args({ parts: ["status", "commits", "timeline", "inline"] }), mac);
    expect(mac).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: W, parts: ["commits", "timeline", "inline"] }));
    expect(reply).toEqual({ declined: [], pr: vm.pr, checks: vm.checks, commits: onMac.commits, timeline: onMac.timeline, inline: onMac.inline });
  });

  it("what the earlier path declines is left to the control plane, keeping the VM's parts", async () => {
    source({ target, pull, ...vm, declined: ["timeline"] });
    const reply = await readCloudPrStatus(args({ parts: ["status", "timeline", "inline"] }),
      before(() => ({ declined: ["timeline"], inline: onMac.inline })));
    expect(reply).toEqual({ declined: ["timeline"], pr: vm.pr, checks: vm.checks, inline: onMac.inline });
  });

  // R11-2: one failed Mac read of the rest rejected the whole reply, dropping the parts the VM had answered.
  it.each(["GITHUB_API_ERROR", "GITHUB_RATE_LIMITED"])("%s on the earlier path keeps the VM's parts; the rest carries the error and is not declined", async code => {
    source({ target, pull, ...vm, declined: ["timeline"] });
    const failed = new NativeCommandError("GitHub could not be reached. Try again.", code);
    const reply = await readCloudPrStatus(args({ parts: ["status", "timeline", "inline"] }), vi.fn(async () => { throw failed; }));
    expect(reply).toEqual({ declined: [], pr: vm.pr, checks: vm.checks,
      failed: { parts: ["timeline", "inline"], code, message: "GitHub could not be reached. Try again." } });
  });

  it("an error without a code on the earlier path, or with every part left to it, stays an error", async () => {
    source({ target, pull, ...vm, declined: ["timeline"] });
    const broken = new Error("unexpected");
    await expect(readCloudPrStatus(args({ parts: ["status", "timeline"] }), vi.fn(async () => { throw broken; }))).rejects.toBe(broken);
    source(null);
    const limited = new NativeCommandError("GitHub's rate limit was reached.", "GITHUB_RATE_LIMITED");
    await expect(readCloudPrStatus(args(), vi.fn(async () => { throw limited; }))).rejects.toBe(limited);
  });

  it.each([
    ["no socket, refused or silent", null],
    ["another branch", { target: { ...target, branch: "main" }, pull, ...vm, declined: [] }],
    ["another repository", { target: { ...target, repositoryId: "43" }, pull, ...vm, declined: [] }],
    ["another PR number", { target, pull: { ...pull, number: 8 }, ...vm, declined: [] }],
    ["a fork's PR (another head repository)", { target, pull: { ...pull, headRepositoryId: "99" }, ...vm, declined: [] }],
    ["another base repository", { target, pull: { ...pull, baseRepositoryId: "99" }, ...vm, declined: [] }],
    ["a PR left by a branch change (another head branch)", { target, pull: { ...pull, headBranch: "old" }, ...vm, declined: [] }],
    ["no PR named", { target, pull: null, ...vm, declined: [] }],
    ["an unreadable reply", { target, pull, ...vm, declined: [], later: true }],
    ["every part declined", { target, pull: null, declined: ["status"] }],
  ])("%s: the whole read goes the way it did before, with its own arguments", async (_name, result) => {
    source(result);
    const mac = before();
    const reply = await readCloudPrStatus(args(), mac);
    expect(mac).toHaveBeenCalledWith(args());
    expect(reply).toEqual({ declined: [], pr: onMac.pr, checks: onMac.checks });
  });

  it("without the renderer's pin, for a repository folder, or with an invalid request, the VM is not asked", async () => {
    const github = source({ target, pull, ...vm, declined: [] });
    const { expected: _pin, ...unpinned } = args();
    const mac = before();
    await readCloudPrStatus(unpinned, mac);
    await readCloudPrStatus(args({ folder: "api" }), mac);
    await readCloudPrStatus({ ...args(), extra: true }, vi.fn(async () => ({ declined: [] })));
    expect(github).not.toHaveBeenCalled();
    expect(mac.mock.calls).toEqual([[unpinned], [args({ folder: "api" })]]);
  });

  it("a failing source is the same as no answer", async () => {
    withdraw = provideDirectGithub({ github: vi.fn(async () => { throw new Error("closed"); }) });
    const mac = before();
    await readCloudPrStatus(args(), mac);
    expect(mac).toHaveBeenCalledWith(args());
  });

  it("passes the Mac path's hop timings to the read sockets' census, and drops them once withdrawn", () => {
    const hop = vi.fn();
    withdraw = provideDirectGithub({ github: vi.fn(async () => null), hop });
    recordCloudPrHop("document", 420);
    expect(hop).toHaveBeenCalledExactlyOnceWith("document", 420);
    withdraw();
    recordCloudPrHop("github", 1);
    expect(hop).toHaveBeenCalledOnce();
  });

  it("withdrawn sockets (disposed) are not asked again", async () => {
    const github = source({ target, pull, ...vm, declined: [] });
    withdraw!();
    await readCloudPrStatus(args(), before());
    expect(github).not.toHaveBeenCalled();
  });
});
