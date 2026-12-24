import { randomBytes, randomUUID } from "node:crypto";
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
  const send = (change: Partial<RemoteGithubIntent> = {}, signer = device) => {
    const payload = JSON.stringify({ format: 1, operationId, hostId: scope.hostId, profileId: scope.profileId, project, use: "fetch", at: Date.now(), ...change });
    const intent = { deviceKey: signer.publicKey, payload, signature: signer.sign(remoteGithubSigned("intent", payload)) };
    return access.transfer(scope, operationId, { operation: "git.fetch", params: { project, intent } }, () => state.allowed, run);
  };
  return { state, send, ask, run, secret, lines, access, scope, operationId, project };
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

it("writes a line when a pull request isn't opened, and none when it is", async () => {
  const f = fixture(), pull = { head: "zeros/" + f.scope.workspaceId, base: "main", title: "Fix", body: "", draft: false };
  const at = Date.now(), seconds = vi.spyOn(Date, "now").mockReturnValueOnce(at).mockReturnValue(at + 2_500);
  try {
    expect(await f.access.openPullRequest(f.scope, { deviceKey: "k", payload: "{}", signature: "s" }, pull, () => true)).toBeNull();
  } finally { seconds.mockRestore(); }
  expect(f.lines).toEqual(["GitHub pull request stopped at open: pull-request-unavailable after 2 s"]);
});
