// remote_hosts_*: strict arguments, and the production build reaches no host
// (live device admission is not enabled), with or without the gate.

import { afterEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ emit: vi.fn() }));
vi.mock("../../events", () => ({ emitEvent: native.emit }));

import {
  REMOTE_HOSTS_EVENT, remoteHostsAnswer, remoteHostsConnect, remoteHostsFeature, remoteHostsList, remoteHostsOperate,
  remoteHostsPending, remoteHostsRead,
} from "../remote-hosts";

const HOST = "00000000-0000-4000-8000-000000000001";
const WORKSPACE = "00000000-0000-4000-8000-000000000002";
const event = {} as never;
const destination = { kind: "workspace", hostId: HOST, workspaceId: WORKSPACE };

afterEach(async () => {
  await remoteHostsFeature({ enabled: false }, event);
  native.emit.mockReset();
});

describe("remote_hosts_* commands", () => {
  it("refuse malformed arguments before reaching the service", async () => {
    const invalid: Array<[typeof remoteHostsRead, Record<string, unknown>]> = [
      [remoteHostsFeature, { enabled: "yes" }],
      [remoteHostsFeature, { enabled: true, extra: 1 }],
      [remoteHostsConnect, { hostId: "studio.local" }],
      [remoteHostsPending, {}],
      [remoteHostsRead, { hostId: HOST, operation: "", destination }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", destination: { ...destination, workspaceId: "../x" } }],
      [remoteHostsRead, { hostId: HOST, operation: "workspace.get", params: [] }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create" }],
      [remoteHostsOperate, { hostId: HOST, operation: "workspace.create", destination, ssh: "owner@studio" }],
      [remoteHostsAnswer, { hostId: HOST, answer: {}, response: {}, cwd: "/" }],
    ];
    for (const [handler, args] of invalid) await expect(async () => handler(args, event)).rejects.toThrow("Invalid remote host request");
  });

  it("refuse while the gate is off, and report not-available with it on: no build admits a live host yet", async () => {
    expect(await remoteHostsList({}, event)).toEqual({ enabled: false, hosts: [] });
    expect(await remoteHostsRead({ hostId: HOST, operation: "workspace.get", destination }, event)).toEqual({ ok: false, reason: "feature-off" });
    expect(await remoteHostsFeature({ enabled: true }, event)).toEqual({ enabled: true });
    expect(native.emit).toHaveBeenCalledWith(REMOTE_HOSTS_EVENT, { kind: "hosts", enabled: true, hosts: [] });
    expect(await remoteHostsList({}, event)).toEqual({ enabled: true, hosts: [] });
    expect(await remoteHostsConnect({ hostId: HOST }, event)).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsRead({ hostId: HOST, operation: "workspace.get", destination }, event)).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsOperate({ hostId: HOST, operation: "workspace.create", destination: { kind: "repository", hostId: HOST, repositoryId: "web" } }, event))
      .toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsPending({ hostId: HOST }, event)).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsAnswer({ hostId: HOST, answer: {}, response: {} }, event)).toEqual({ ok: false, reason: "not-available" });
  });
});
