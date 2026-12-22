import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { remoteGithubSigned, type RemoteGithubIntent } from "@zeros/protocol/remote-github";
import { generateDeviceKey, nodeRemoteCrypto } from "../device-keys";
import { HostGithubAccess } from "../github-access";

function fixture() {
  const host = generateDeviceKey().signer, device = generateDeviceKey().signer;
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1,
    workspaceId: randomUUID(), bindingGeneration: 1, repositoryId: "web" };
  const operationId = randomUUID(), project = "owner/web";
  const state = { allowed: true, origin: "git@github.com:owner/web.git" };
  const secret = randomBytes(22).toString("hex");
  const ask = vi.fn(async (signed: { payload: string; signature: string }) => {
    expect(nodeRemoteCrypto.verify(host.publicKey, remoteGithubSigned("request", signed.payload), signed.signature)).toBe(true);
    return Buffer.from(JSON.stringify({ state: "token", token: secret, expiresInMs: 60_000 }));
  });
  const access = new HostGithubAccess({ signer: host, deviceKey: () => device.publicKey, origin: () => state.origin, ask });
  const run = vi.fn(async (target: { token: Buffer }) => target.token.toString() === secret);
  const send = (change: Partial<RemoteGithubIntent> = {}, signer = device) => {
    const payload = JSON.stringify({ format: 1, operationId, hostId: scope.hostId, profileId: scope.profileId, project, use: "fetch", at: Date.now(), ...change });
    const intent = { deviceKey: signer.publicKey, payload, signature: signer.sign(remoteGithubSigned("intent", payload)) };
    return access.transfer(scope, operationId, { operation: "git.fetch", params: { project, intent } }, () => state.allowed, run);
  };
  return { state, send, ask, run, secret };
}

it("binds the device to this host, profile, operation, use and approved GitHub origin before asking", async () => {
  const f = fixture();
  for (const mismatch of [{ hostId: randomUUID() }, { profileId: randomUUID() }, { operationId: randomUUID() },
    { use: "push" as const }, { project: "other/repo" }]) expect(await f.send(mismatch)).toEqual({ refusal: "fetch-refused" });
  expect(await f.send({}, generateDeviceKey().signer)).toEqual({ refusal: "fetch-refused" });
  for (const origin of ["git@github.com:owner/other.git", "https://github.com.example.org/owner/web", "file:///owner/web"]) {
    f.state.origin = origin;
    expect(await f.send()).toEqual({ refusal: "fetch-refused" });
  }
  expect(f.ask).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
});

it("checks again after the answer and wipes the token even if Git fails", async () => {
  const f = fixture();
  expect(await f.send()).toEqual({ result: true });
  expect(f.run.mock.calls[0]![0].token.every(b => b === 0)).toBe(true);
  f.run.mockRejectedValueOnce(new Error(f.secret));
  expect(await f.send()).toEqual({ refusal: "github-unavailable" });
  expect(f.run.mock.calls[1]![0].token.every(b => b === 0)).toBe(true);
  const current = f.ask.getMockImplementation()!;
  f.ask.mockImplementationOnce(async signed => { f.state.allowed = false; return current(signed); });
  expect(await f.send()).toEqual({ refusal: "access-changed" });
  f.state.allowed = true;
  f.ask.mockRejectedValueOnce(new Error(f.secret));
  expect(await f.send()).toEqual({ refusal: "github-unavailable" });
  expect(f.run).toHaveBeenCalledTimes(2);
});
