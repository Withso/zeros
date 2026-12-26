import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { remoteGithubSigned, type RemoteGithubIntent } from "@zeros/protocol/remote-github";
import { generateDeviceKey, nodeRemoteCrypto } from "../device-keys";
import { askGithubAt, HostGithubAccess } from "../github-access";
import { TransferStopped } from "../publish-branch";
import { CheckoutUncertain } from "../../../../shared/remote-checkout-contract";

function fixture() {
  const host = generateDeviceKey().signer, device = generateDeviceKey().signer;
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1,
    workspaceId: randomUUID(), bindingGeneration: 1, repositoryId: "web" };
  const operationId = randomUUID(), project = "owner/web";
  const state = { allowed: true, project: "owner/web" as string | null };
  const secret = randomBytes(22).toString("hex");
  const ask = vi.fn(async (signed: { payload: string; signature: string }) => {
    expect(nodeRemoteCrypto.verify(host.publicKey, remoteGithubSigned("request", signed.payload), signed.signature)).toBe(true);
    return Buffer.from(JSON.stringify({ state: "token", token: secret, expiresInMs: 60_000 }));
  });
  const lines: string[] = [];
  const access = new HostGithubAccess({ signer: host, deviceKey: () => device.publicKey, project: () => state.project, ask, log: line => lines.push(line) });
  const run = vi.fn(async (target: { token: Buffer }) => target.token.toString() === secret);
  const fetched = (access: { token: Buffer } | "own") => access === "own" ? Promise.resolve(true) : run(access);
  const send = (change: Partial<RemoteGithubIntent> = {}, signer = device) => {
    const payload = JSON.stringify({ format: 1, operationId, hostId: scope.hostId, profileId: scope.profileId, project, use: "fetch", at: Date.now(), ...change });
    const intent = { deviceKey: signer.publicKey, payload, signature: signer.sign(remoteGithubSigned("intent", payload)) };
    return access.transfer(scope, operationId, { operation: "git.fetch", params: { project, intent } }, () => state.allowed, run);
  };
  const sign = (payload: string) => ({ deviceKey: device.publicKey, payload, signature: device.sign(remoteGithubSigned("intent", payload)) });
  return { state, send, sign, ask, run, fetched, secret, lines, access, scope, operationId, project };
}

it("binds the device to this host, profile, operation, use and approved GitHub origin before asking", async () => {
  const f = fixture();
  for (const mismatch of [{ hostId: randomUUID() }, { profileId: randomUUID() }, { operationId: randomUUID() },
    { use: "push" as const }, { project: "other/repo" }]) expect(await f.send(mismatch)).toEqual({ refusal: "fetch-refused" });
  expect(await f.send({}, generateDeviceKey().signer)).toEqual({ refusal: "fetch-refused" });
  f.state.project = "other/repo";
  expect(await f.send()).toEqual({ refusal: "fetch-refused" });
  f.state.project = null;
  expect(await f.send()).toEqual({ refusal: "github-not-set" });
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});

it("checks again after the answer and wipes the token even if Git fails", async () => {
  const f = fixture();
  expect(await f.send()).toEqual({ result: true });
  expect(f.run.mock.calls[0]![0].token.every(b => b === 0)).toBe(true);
  f.run.mockRejectedValueOnce(new Error(f.secret));
  expect(await f.send()).toEqual({ refusal: "host-operation-failed" });
  expect(f.run.mock.calls[1]![0].token.every(b => b === 0)).toBe(true);
  const current = f.ask.getMockImplementation()!;
  f.ask.mockImplementationOnce(async signed => { f.state.allowed = false; return current(signed); });
  expect(await f.send()).toEqual({ refusal: "access-changed" });
  f.state.allowed = true;
  f.ask.mockRejectedValueOnce(new Error(f.secret));
  expect(await f.send()).toEqual({ refusal: "github-unavailable" });
  expect(f.run).toHaveBeenCalledTimes(2);
});

it("does not end membership when a person lost Push, and rechecks the approved project after the reply", async () => {
  const f = fixture();
  f.ask.mockResolvedValueOnce(Buffer.from(JSON.stringify({ state: "refused", reason: "not-allowed" })));
  expect(await f.send()).toEqual({ refusal: "capability-not-granted" });
  const ask = f.ask.getMockImplementation()!;
  f.ask.mockImplementationOnce(async signed => {
    f.state.project = "other/private";
    return ask(signed);
  });
  expect(await f.send()).toEqual({ refusal: "access-changed" });
  expect(f.run).not.toHaveBeenCalled();
});

it("asks the control plane this host was enrolled with, whole address included", async () => {
  const asked: string[] = [];
  const ask = (origin: string) => askGithubAt(origin, (async (url: URL) => {
    asked.push(String(url));
    return new Response("{}");
  }) as typeof fetch)({ payload: "{}", keyId: "k", signature: "s" });
  await ask("https://api.example.test");
  await ask("https://dev-api.example.test/p/slot/lease");
  expect(asked).toEqual(["https://api.example.test/v1/remote-hosts/github-access", "https://dev-api.example.test/p/slot/lease/v1/remote-hosts/github-access"]);
  expect(() => askGithubAt("http://api.example.test")).toThrow("HTTPS");
});

it("writes one line for each push or fetch that stops, with its step, reason and seconds, and nothing it was given", async () => {
  const f = fixture();
  expect(await f.send()).toEqual({ result: true });
  expect(f.lines).toEqual([]);
  f.run.mockRejectedValueOnce(new TransferStopped("github-unreachable", "connect", "timeout"));
  expect(await f.send()).toEqual({ refusal: "github-unreachable" });
  f.run.mockRejectedValueOnce(new TransferStopped("git-folder-refused", "check"));
  expect(await f.send()).toEqual({ refusal: "git-folder-refused" });
  f.run.mockRejectedValueOnce(new Error(f.secret + " " + f.project));
  expect(await f.send()).toEqual({ refusal: "host-operation-failed" });
  f.ask.mockRejectedValueOnce(new Error(f.secret));
  expect(await f.send()).toEqual({ refusal: "github-unavailable" });
  f.ask.mockResolvedValueOnce(Buffer.from(JSON.stringify({ state: "refused", reason: "device-clock-wrong" })));
  expect(await f.send()).toEqual({ refusal: "device-clock-wrong" });
  // The push began: the caller says so, and the line says where it was.
  f.run.mockRejectedValueOnce(Object.assign(new CheckoutUncertain(), { cause: new TransferStopped("github-unreachable", "push", "broken off") }));
  await expect(f.send()).rejects.toBeInstanceOf(CheckoutUncertain);
  expect(f.lines).toEqual([
    "GitHub fetch stopped at connect: github-unreachable (timeout) after 0 s",
    "GitHub fetch stopped at check: git-folder-refused after 0 s",
    "GitHub fetch stopped: host-operation-failed after 0 s",
    "GitHub fetch stopped at access: github-unavailable after 0 s",
    "GitHub fetch stopped at access: device-clock-wrong after 0 s",
    "GitHub fetch stopped at push: outcome-unknown (broken off) after 0 s",
  ]);
  expect(f.lines.join("\n")).not.toMatch(new RegExp([f.secret, f.project, f.scope.workspaceId, f.scope.controllerId, f.operationId, "https?:"].join("|")));
});

it("stops waiting for the access to a new workspace's base in time, and says so in one line", async () => {
  const f = fixture(), standing = { access: () => new Promise<never>(() => {}), projects: () => [f.project] }, given = { ...standing, access: async () => ({ state: "token" as const, token: f.secret, expiresAt: Date.now() + 60_000 }) };
  expect(await f.access.fetchForBase("web", standing, () => true, Date.now() + 50, f.fetched)).toEqual({ refusal: "github-unavailable" });
  expect(await f.access.fetchForBase("other", given, () => true, Date.now() + 5_000, f.fetched)).toEqual({ result: true });
  f.run.mockRejectedValueOnce(new TransferStopped("github-unreachable", "fetch", "timeout"));
  await f.access.fetchForBase("other", given, () => true, Date.now() + 5_000, f.fetched);
  expect(f.lines).toEqual(["GitHub fetch for a new workspace stopped at access: github-unavailable (timeout) after 0 s", "GitHub fetch for a new workspace stopped at fetch: github-unreachable (timeout) after 0 s"]);
});

it("lets the next workspaces of a repository begin at once for an hour after a fetch that ended at its limit", async () => {
  const f = fixture(), standing = { projects: () => [f.project], access: vi.fn(async () => ({ state: "token" as const, token: f.secret, expiresAt: Date.now() + 3 * 3_600_000 })) };
  const start = Date.now(), clock = vi.spyOn(Date, "now").mockReturnValue(start), fetch = (repository = "web") => f.access.fetchForBase(repository, standing, () => true, Date.now() + 30_000, f.fetched);
  // What ended by itself is tried again.
  for (const [reason, detail] of [["github-unreachable", "refused"], ["github-denied", "http 403"]] as const) { f.run.mockRejectedValueOnce(new TransferStopped(reason, "connect", detail)); await fetch(); }
  expect(f.lines).toHaveLength(2);
  f.run.mockRejectedValueOnce(new TransferStopped("github-unreachable", "fetch", "timeout"));
  await fetch();
  f.run.mockClear(); standing.access.mockClear();
  clock.mockReturnValue(start + 3_600_000 - 1);
  expect(await fetch()).toEqual({ refusal: "github-unavailable" });
  expect([f.run.mock.calls.length, standing.access.mock.calls.length, f.lines.slice(2)]).toEqual([0, 0, [
    "GitHub fetch for a new workspace stopped at fetch: github-unreachable (timeout) after 0 s",
    "GitHub fetch for a new workspace left out: the last one ended at its limit",
  ]]);
  expect(await fetch("other")).toEqual({ result: true });
  clock.mockReturnValue(start + 3_600_000);
  expect(await fetch()).toEqual({ result: true });
  expect(await fetch()).toEqual({ result: true });
});

it("fetches for a new workspace with one person's word, within the same time", async () => {
  const f = fixture(), payload = (change: Partial<RemoteGithubIntent> = {}) => JSON.stringify({ format: 1, operationId: f.operationId, hostId: f.scope.hostId, profileId: f.scope.profileId, project: f.project, use: "fetch", at: Date.now(), ...change });
  const fetch = (change?: Partial<RemoteGithubIntent>, until = Date.now() + 30_000) => f.access.fetchForBase("web", { scope: f.scope, operationId: f.operationId, project: f.project, intent: f.sign(payload(change)) }, () => f.state.allowed, until, f.fetched);
  expect(await fetch()).toEqual({ result: true });
  expect(JSON.parse(f.ask.mock.calls[0]![0].payload)).toEqual({ format: 1, hostId: f.scope.hostId, profileId: f.scope.profileId, intent: expect.anything() });
  expect(f.run.mock.calls[0]![0].token.every(byte => byte === 0)).toBe(true);
  for (const change of [{ use: "push" as const }, { operationId: randomUUID() }, { project: "other/repo" }]) expect(await fetch(change)).toEqual({ refusal: "fetch-refused" });
  expect(f.ask).toHaveBeenCalledOnce();
  // Zeros answers after the time is over: nobody uses that access, and nobody keeps it.
  let answer!: (bytes: Buffer<ArrayBuffer>) => void;
  const late = Buffer.from(JSON.stringify({ state: "token", token: f.secret, expiresInMs: 60_000 }));
  f.ask.mockImplementationOnce(() => new Promise<Buffer<ArrayBuffer>>(resolve => { answer = resolve; }));
  f.lines.length = 0;
  expect(await fetch({}, Date.now() + 50)).toEqual({ refusal: "github-unavailable" });
  answer(late);
  await vi.waitFor(() => expect(late.every(byte => byte === 0)).toBe(true));
  expect([f.run.mock.calls.length, f.lines]).toEqual([1, ["GitHub fetch for a new workspace stopped at access: github-unavailable (timeout) after 0 s"]]);
});

it("doesn't rest for a branch that somebody picked", async () => {
  const f = fixture(), standing = { projects: () => [f.project], access: async () => ({ state: "token" as const, token: f.secret, expiresAt: Date.now() + 60_000 }) };
  const fetch = (picked?: boolean) => f.access.fetchForBase("web", standing, () => true, Date.now() + 30_000, f.fetched, picked);
  f.run.mockRejectedValueOnce(new TransferStopped("github-unreachable", "fetch", "timeout"));
  await fetch(true);
  // A large branch says nothing about the one that others begin from.
  expect(await fetch()).toEqual({ result: true });
  f.run.mockRejectedValueOnce(new TransferStopped("github-unreachable", "fetch", "timeout"));
  await fetch();
  expect([await fetch(), await fetch(true)]).toEqual([{ refusal: "github-unavailable" }, { result: true }]);
});

it("names the branch of GitHub's that a push goes on with, and stops at its refusal", async () => {
  const f = fixture(), payload = JSON.stringify({ format: 1, operationId: f.operationId, hostId: f.scope.hostId, profileId: f.scope.profileId, project: f.project, use: "push", at: Date.now() });
  const push = (branch?: string | null) => f.access.transfer(f.scope, f.operationId, { operation: "git.push", params: { project: f.project, expectedHead: "a".repeat(40), expectedRemote: null, intent: f.sign(payload) } }, () => true, f.run, branch);
  expect([await push("next"), await push(null), await push()]).toEqual(Array(3).fill({ result: true }));
  expect(f.ask.mock.calls.map(([signed]) => JSON.parse(signed.payload).branch)).toEqual(["next", undefined, undefined]);
  f.ask.mockResolvedValueOnce(Buffer.from(JSON.stringify({ state: "refused", reason: "default-branch" })));
  expect(await push("main")).toEqual({ refusal: "default-branch" });
  const standing = { access: vi.fn(async () => ({ state: "refused" as const, reason: "default-branch" as const })), projects: () => [f.project] };
  expect(await f.access.pushStanding("web", standing, () => true, f.run, "main")).toEqual({ refusal: "default-branch" });
  expect(standing.access.mock.calls).toEqual([[f.project, undefined, "main"]]);
  expect([f.run.mock.calls.length, f.lines]).toEqual([3, Array(2).fill("GitHub push stopped at access: default-branch after 0 s")]);
});

it("says of a fetch with the computer's own sign-in that it was one, and rests after it too", async () => {
  const f = fixture(), run = vi.fn(async (access: { token: Buffer } | "own", current: () => boolean) => [access, current()]);
  const fetch = () => f.access.fetchForBase("web", "own", () => f.state.allowed, Date.now() + 30_000, run);
  f.state.project = null;
  expect(await fetch()).toEqual({ result: ["own", true] });
  f.state.allowed = false;
  expect(await fetch()).toEqual({ result: ["own", false] });
  for (const [reason, detail] of [["github-denied", undefined], ["git-stopped", "unknown host"], ["github-unreachable", "timeout"]] as const) { run.mockRejectedValueOnce(new TransferStopped(reason, "connect", detail)); await fetch(); }
  await fetch();
  expect(f.lines).toEqual(["stopped at connect: denied after 0 s", "stopped at connect: git-stopped (unknown host) after 0 s", "stopped at connect: unreachable (timeout) after 0 s", "left out: the last one ended at its limit"]
    .map(how => "Git fetch for a new workspace with this computer's own sign-in " + how));
  expect([run.mock.calls.length, f.ask.mock.calls.length]).toEqual([5, 0]);
});

it("writes a line when a pull request isn't opened, and none when it is", async () => {
  const f = fixture(), pull = { head: "zeros/" + f.scope.workspaceId, base: "main", title: "Fix", body: "", draft: false };
  const at = Date.now(), seconds = vi.spyOn(Date, "now").mockReturnValueOnce(at).mockReturnValue(at + 2_500);
  try {
    expect(await f.access.openPullRequest(f.scope, { deviceKey: "k", payload: "{}", signature: "s" }, pull, () => true)).toBeNull();
  } finally { seconds.mockRestore(); }
  expect(f.lines).toEqual(["GitHub pull request stopped at open: pull-request-unavailable after 2 s"]);
});

it("pushes with the repository's own access only while that counts, wipes it, and has one that GitHub refused looked at again", async () => {
  const f = fixture(), given = { state: "token" as const, token: f.secret, expiresAt: Date.now() + 60_000 };
  const standing = { access: vi.fn(async (_project: string, _rejected?: string) => given as typeof given | { state: "none" }), projects: () => works }, push = () => f.access.pushStanding("web", standing, () => f.state.allowed, f.run);
  let works = [f.project];
  expect(await push()).toEqual({ result: true });
  expect(f.run.mock.calls[0]![0].token.every(byte => byte === 0)).toBe(true);
  // Each of these ends while Zeros is asked.
  const meanwhile: [() => void, () => void][] = [[() => { f.state.allowed = false; }, () => { f.state.allowed = true; }], [() => { works = []; }, () => { works = [f.project]; }],
    [() => { f.state.project = "owner/other"; }, () => { f.state.project = f.project; }]];
  for (const [ends, back] of meanwhile) {
    standing.access.mockImplementationOnce(async () => { ends(); return given; });
    expect(await push()).toEqual({ refusal: "access-changed" });
    back();
  }
  standing.access.mockResolvedValueOnce({ ...given, expiresAt: Date.now() - 1 });
  expect(await push()).toEqual({ refusal: "access-changed" });
  standing.access.mockResolvedValueOnce({ state: "none" });
  expect(await push()).toEqual({ refusal: "github-unavailable" });
  expect(f.run).toHaveBeenCalledOnce();

  standing.access.mockClear();
  f.run.mockRejectedValueOnce(new TransferStopped("github-denied", "push"));
  expect(await push()).toEqual({ refusal: "github-denied" });
  expect(standing.access.mock.calls).toEqual([[f.project, undefined, undefined], [f.project, createHash("sha256").update(f.secret).digest("hex")]]);
  f.state.project = null;
  expect(await push()).toEqual({ refusal: "github-not-set" });
  // Zeros' server gives this access, not the one for a single push.
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.lines.join("\n")).not.toMatch(new RegExp([f.secret, f.project].join("|")));
});
