import { describe, expect, it, vi } from "vitest";
import { BoatCloudV2Compute } from "./boat.js";
import { FakeBoat } from "./__fixtures__/boat-fake.js";
import { BoatApiClient } from "./boat-client.js";

describe("cloud v2 Boat compute", () => {
  const client = () => ({ request: vi.fn() });

  const workspace = { kind: "workspace", organizationId: "org-1", workspaceId: "ws-1" } as const;
  const backup = { ...workspace, kind: "backup-copy" } as const;

  it("checks just the refused snapshot on a missing private base and preserves the original refusal", async () => {
    const boat = client(), snapshotRefused = vi.fn(async () => {});
    const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", snapshotRefused });
    const error = Object.assign(new Error("gone"), { httpStatus: 404 });
    boat.request.mockRejectedValue(error);
    const input = { ...workspace, key: "key", name: "machine", env: {} };
    await expect(compute.create({ ...input, from: "lost" })).rejects.toBe(error);
    await expect(compute.create(input)).rejects.toBe(error);
    expect(snapshotRefused).toHaveBeenCalledExactlyOnceWith("lost");
  });

  it.each([null, undefined, "0", -1, 0.03, NaN])("free starts only accepts numeric zero, defers %s", async nextStartDollars => {
    const boat = client();
    boat.request.mockResolvedValue({ nextStartDollars });
    const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", freeStartsOnly: true });
    expect(await compute.freeStarts!.allow()).toBe(false);
    expect(await compute.freeStarts!.allow()).toBe(false);
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/limits", { method: "GET", timeoutMs: 3000 });
  });

  it("free starts waits on a failed read, expires the wait and checks afresh after each kind of start", async () => {
    const boat = client(), now = vi.spyOn(Date, "now").mockReturnValue(1000);
    try {
      const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", freeStartsOnly: true });
      const gate = compute.freeStarts!;
      boat.request.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ nextStartDollars: 0 });
      expect(await gate.allow()).toBe(false);
      now.mockReturnValue(31_000);
      expect(await gate.allow()).toBe(true);
      for (const start of [
        () => compute.create({ ...workspace, key: "x", name: "sandbox", env: {} }),
        () => compute.fork("bx_source", { ...workspace, key: "y", ttlSeconds: 300 }),
        () => compute.resume("bx_source"),
      ]) {
        boat.request.mockResolvedValueOnce({ sandbox: { id: "bx_child" } }).mockResolvedValueOnce({ nextStartDollars: 0.03 });
        await start();
        expect(await gate.allow()).toBe(false);
      }
      expect(boat.request.mock.calls.filter(([path]) => path === "/limits")).toHaveLength(5);
      expect(new BoatCloudV2Compute(boat).freeStarts).toBeUndefined();
    } finally { now.mockRestore(); }
  });

  it("free starts never shares a quote or uses one overtaken by a person's start", async () => {
    const boat = client(), quote = Promise.withResolvers<{ nextStartDollars: number }>();
    boat.request.mockReturnValueOnce(quote.promise).mockResolvedValueOnce({}).mockResolvedValueOnce({ nextStartDollars: 0 });
    const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", freeStartsOnly: true });
    const gate = compute.freeStarts!, first = gate.allow();
    expect(await gate.allow()).toBe(false);
    await compute.resume("bx_source");
    quote.resolve({ nextStartDollars: 0 });
    expect(await first).toBe(false);
    expect(await gate.allow()).toBe(true);
    expect(await gate.allow()).toBe(false);
    expect(boat.request).toHaveBeenCalledTimes(3);
  });

  it("free starts logs only changes in price category, with no provider text", async () => {
    const boat = client(), log = vi.fn(), now = vi.spyOn(Date, "now");
    try {
      const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", freeStartsOnly: true, info: log });
      let time = 0;
      for (const price of [0, 0, 0.03, 0.05, null, null, "bad", undefined, 0]) {
        now.mockReturnValue(time += 30_000);
        boat.request.mockResolvedValueOnce({ nextStartDollars: price, message: "private" });
        await compute.freeStarts!.allow();
      }
      expect(log.mock.calls.map(([line]) => line)).toEqual(["free", "costs $0.03", "would fail", "not readable", "free"]
        .map(value => `[cloud-v2] Boat next start: ${value}`));
    } finally { now.mockRestore(); }
  });

  it("starts nothing of our own while people wait for a place, and never asks a price for it", async () => {
    const boat = client();
    let waiting = true;
    boat.request.mockResolvedValue({ nextStartDollars: 0 });
    const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", freeStartsOnly: true, peopleWait: () => waiting, info: () => {} });
    expect(await compute.freeStarts!.allow()).toBe(false);
    expect(boat.request).not.toHaveBeenCalled();
    // A person's start doesn't ask, whatever it costs.
    await compute.resume("bx_source");
    expect(boat.request.mock.calls.map(([path]) => path)).toEqual(["/sandboxes/bx_source/resume"]);
    waiting = false;
    expect(await compute.freeStarts!.allow()).toBe(true);
  });

  it("says once that Boat fills up over 70 %, and again only after it was below", async () => {
    const boat = client(), log = vi.fn(), now = vi.spyOn(Date, "now");
    try {
      const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", freeStartsOnly: true, info: log });
      let time = 0;
      for (const activeSandboxes of [100, 231, 232, 300, 330, null, 231, 240]) {
        now.mockReturnValue(time += 60_000);
        boat.request.mockResolvedValueOnce({ nextStartDollars: 0, activeSandboxes, maxActiveSandboxes: 330 });
        compute.freeStarts!.look!();
        // Many starts in one minute look once.
        compute.freeStarts!.look!();
        await vi.waitFor(() => expect(boat.request).toHaveBeenCalledTimes(time / 60_000));
        await Promise.resolve(); await Promise.resolve();
      }
      expect(log.mock.calls.map(([line]) => line)).toEqual([232, 240].map(taken => `[cloud-v2] Boat is filling up: ${taken} of 330 places taken`));
    } finally { now.mockRestore(); }
  });

  // Every create/fork caller must supply a BoatMachine. Cover the stock, snapshot and fork bodies by kind.
  const machines = [
    ["shared base", "stock", { kind: "base-build" }],
    ["Cloud Computer", "stock", { kind: "computer-build", organizationId: "org-1" }],
    ["new workspace", "snapshot", workspace],
    ["workspace from a plain base", "stock", workspace],
    ["workspace from a ready copy", "fork", workspace],
    ["restore from a backup", "snapshot", workspace],
    ["restore from a ready copy", "fork", workspace],
    ["clean rebuild", "snapshot", workspace],
    ["clean rebuild from a ready copy", "fork", workspace],
    ["backup retry", "fork", backup],
    ["recovery", "snapshot", { ...workspace, kind: "recovery" }],
    ["new ready copy", "snapshot", { kind: "ready-copy", organizationId: "org-1" }],
    ["renewed ready copy", "fork", { kind: "ready-copy", organizationId: "org-1" }],
    ["ready copy check", "fork", { kind: "ready-copy-test", organizationId: "org-1" }],
  ] as const;
  it.each(machines)("sends only the intended settings for %s", async (_purpose, source, machine) => {
    const boat = client(), compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", cleanMachines: true });
    boat.request.mockResolvedValue({ sandbox: { id: "bx_child123" } });
    const env = "workspaceId" in machine && source !== "fork" ? { ZEROS_WORKSPACE_ID: machine.workspaceId } : {};
    if (source === "fork") await compute.fork("bx_source12", { ...machine, key: "key", ttlSeconds: 600 });
    else await compute.create({ ...machine, key: "key", name: "builder", env, ...(source === "snapshot" ? { from: "saved-one" } : {}) });
    expect(boat.request).toHaveBeenCalledExactlyOnceWith(source === "fork" ? "/sandboxes/bx_source12/fork" : "/sandboxes", {
      method: "POST", idempotencyKey: "key", body: {
        type: "default", ttlSeconds: source === "fork" ? 600 : 86400, monitoring: false, env, noEnv: true,
        ...(source === "stock" ? {} : { keepFiles: true }), ...(source === "fork" ? {} : { name: "builder" }),
        ...(source === "snapshot" ? { from: "saved-one" } : {}),
        labels: { "zeros-channel": "alpha", "zeros-kind": machine.kind, "zeros-request": expect.stringMatching(/^[a-f0-9]{64}$/),
          ...(machine.kind === "base-build" ? {} : { "zeros-organization": "org-1" }),
          ...(["workspace", "backup-copy", "recovery"].includes(machine.kind) ? { "zeros-workspace": "ws-1" } : {}) },
      },
    });
  });

  it.each(machines)("limits clean starts to listed organizations for %s", async (_purpose, source, machine) => {
    const listed = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const boat = client(), compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", cleanMachines: new Set([listed]) });
    boat.request.mockResolvedValue({ sandbox: { id: "bx_child123" } });
    for (const organizationId of [listed, other]) {
      const target = machine.kind === "base-build" ? machine : { ...machine, organizationId };
      if (source === "fork") await compute.fork("bx_source12", { ...target, key: organizationId, ttlSeconds: 600 });
      else await compute.create({ ...target, key: organizationId, name: "builder", env: {}, ...(source === "snapshot" ? { from: "saved-one" } : {}) });
      const { body } = boat.request.mock.lastCall![1];
      const enabled = machine.kind !== "base-build" && organizationId === listed;
      expect(body.noEnv).toBe(enabled ? true : undefined);
      expect(body.keepFiles).toBe(enabled && source !== "stock" ? true : undefined);
      expect(body.labels["zeros-organization"]).toBe(machine.kind === "base-build" ? undefined : organizationId);
    }
  });

  it.each(machines)("resizes only a listed workspace for %s", async (_purpose, source, machine) => {
    const boat = client();
    boat.request.mockResolvedValue({ sandbox: { id: "bx_child123" } });
    for (const organizations of [undefined, new Set(["other"]), new Set(["org-1"])]) {
      const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", ...(organizations ? { largeMachines: organizations } : {}) });
      if (source === "fork") await compute.fork("bx_source12", { ...machine, key: "key", ttlSeconds: 600 });
      else await compute.create({ ...machine, key: "key", name: "machine", env: {}, ...(source === "snapshot" ? { from: "saved-one" } : {}) });
    }
    const [original, unlisted, listed] = boat.request.mock.calls;
    expect(unlisted).toEqual(original);
    const sized = machine.kind === "workspace" || machine.kind === "recovery";
    expect(listed).toEqual([original![0], { ...original![1], body: { ...original![1].body, type: sized ? "large" : "default" } }]);
  });

  function sizes() {
    const fetcher = vi.fn<typeof fetch>(), warn = vi.fn();
    const client = new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher });
    const compute = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha", largeMachines: new Set(["org-1"]), warn });
    const bodies = () => fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    return { compute, fetcher, warn, bodies };
  }

  it.each(["create", "fork", "resume"])("falls back once on a size refusal during %s and keeps the same labels", async action => {
    const { compute, fetcher, warn, bodies } = sizes();
    fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "machine_class_plan_required" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ok: true, sandbox: { id: "bx_child123" } }));
    if (action === "resume") await compute.resume("bx_source12", 600, "large");
    else if (action === "fork") await compute.fork("bx_source12", { ...workspace, key: "key", ttlSeconds: 600 });
    else await compute.create({ ...workspace, key: "key", name: "machine", env: {} });
    expect(bodies()[0].type).toBe("large");
    expect(bodies()).toEqual([bodies()[0], { ...bodies()[0], type: "default" }]);
    const key = new Headers(fetcher.mock.calls[1]![1]?.headers).get("idempotency-key");
    if (action === "resume") expect(key).toBeNull();
    else expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each(["create", "fork"])("recovers a refused %s when Boat holds the old body and the default reply is lost", async action => {
    for (const next of ["same", "switch off", "new entitlement"]) {
      const { compute, fetcher } = sizes();
      const receipts = new Map<string, { body: string; id?: string }>();
      const machines: { id: string; labels: Record<string, string>; ttlSeconds: number }[] = [];
      let lose = true, allowed = false;
      fetcher.mockImplementation(async (_url, init) => {
        if (init?.method === "GET") return Response.json({ ok: true, sandboxes: machines, pageInfo: { hasMore: false } });
        const key = new Headers(init?.headers).get("idempotency-key")!, body = String(init?.body);
        const prior = receipts.get(key);
        if (prior && prior.body !== body) return Response.json({ ok: false, code: "idempotency_key_reused" }, { status: 409 });
        if (prior?.id) return Response.json({ ok: true, sandbox: { id: prior.id } });
        const { type, labels, ttlSeconds } = JSON.parse(body);
        if (type === "large" && !allowed) {
          receipts.set(key, { body });
          return Response.json({ ok: false, code: "machine_class_plan_required" }, { status: 403 });
        }
        const id = `bx_created${machines.length}`;
        machines.push({ id, labels, ttlSeconds });
        receipts.set(key, { body, id });
        if (lose) { lose = false; throw new Error("reply lost"); }
        return Response.json({ ok: true, sandbox: { id } });
      });
      const start = (boat: BoatCloudV2Compute) => action === "create"
        ? boat.create({ ...workspace, name: "workspace", key: "initial", env: {} })
        : boat.fork("bx_source12", { ...workspace, key: "initial", ttlSeconds: 600 });
      await expect(start(compute)).rejects.toMatchObject({ retryable: true });
      expect(machines).toHaveLength(1);
      if (next === "new entitlement") { receipts.delete("initial"); allowed = true; }
      const after = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }),
        undefined, undefined, { channel: "alpha", ...(next === "switch off" ? {} : { largeMachines: new Set(["org-1"]) }), warn: vi.fn() });
      expect(await start(after)).toEqual({ sandboxId: machines.at(-1)!.id });
      expect(machines).toHaveLength(next === "new entitlement" ? 2 : 1);
      const first = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
      for (const machine of machines) expect(machine).toMatchObject({ labels: first.labels, ttlSeconds: action === "create" ? 86400 : 600 });
    }
  });

  it.each([[429, "machine_class_plan_required"], [503, "machine_class_plan_required"], [403, "permission_denied"], [409, "sandbox_starting"]] as const)(
    "never substitutes a machine on %i %s", async (status, code) => {
      const { compute, fetcher, warn } = sizes();
      fetcher.mockResolvedValueOnce(Response.json({ ok: false, code }, { status }));
      await expect(compute.resume("bx_source12", 600, "large")).rejects.toMatchObject({ httpStatus: status });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
    });

  it.each(["type_too_small", "sandbox_running_stop_first"])("resumes the same disk with no resize on %s", async code => {
    const { compute, fetcher, bodies } = sizes();
    fetcher.mockResolvedValueOnce(Response.json({ ok: false, code }, { status: 409 })).mockResolvedValueOnce(Response.json({ ok: true }));
    await compute.resume("bx_source12", 600, "default");
    expect(bodies()).toEqual([{ ttlSeconds: 600, type: "default" }, { ttlSeconds: 600 }]);
    expect(fetcher.mock.calls.every(([url]) => String(url).endsWith("/bx_source12/resume"))).toBe(true);
  });

  it("only trusts the current machine’s reported size", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    for (const [reported, cpus] of [[{ type: "large", vcpu: 8 }, 8], [{ type: "default" }, 4], [{ vcpu: 8 }, 8],
      [{}, undefined], [{ id: "bx_another", type: "large" }, undefined], [{ type: "large", vcpu: 4 }, undefined],
      [{ type: "unknown" }, undefined], [{ vcpu: 5 }, undefined]] as const) {
      boat.request.mockResolvedValueOnce({ sandbox: { id: "bx_source12", state: "running", ...reported } });
      expect((await compute.inspect("bx_source12")).cpus).toBe(cpus);
    }
  });

  it("labels both actions by default and leaves the machine environment policy unchanged", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "production" });
    boat.request.mockResolvedValue({ sandbox: { id: "bx_child123" } });
    await compute.create({ ...workspace, key: "ws", name: "machine", from: "saved-one", env: {} });
    await compute.fork("bx_source12", { ...backup, key: "backup", ttlSeconds: 600 });
    for (const [, request] of boat.request.mock.calls) {
      expect(request.body.labels["zeros-channel"]).toBe("production");
      expect(request.body).not.toHaveProperty("noEnv");
      expect(request.body).not.toHaveProperty("keepFiles");
    }
  });

  it("leaves machine settings and labels to the preview gateway and still extends leases", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true, sandbox: { id: "bx_child123" } }));
    const client = new BoatApiClient({ preview: { id: "abcd1234", proof: "a".repeat(64) }, fetch: fetcher, timeoutMs: 1000 });
    const compute = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha", previewScope: "preview", cleanMachines: true, largeMachines: new Set(["org-1"]) });
    await compute.create({ ...workspace, key: "ws", name: "machine", from: "saved-one", env: {} });
    await compute.label("bx_child123", workspace);
    await client.request("/sandboxes/bx_child123", { method: "PATCH", body: { labels: { "zeros-channel": "preview" } } });
    await compute.extendLease("bx_child123", 600);
    expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { type: "default", name: "machine", from: "saved-one", ttlSeconds: 86400, env: {}, monitoring: false },
      { ttlSeconds: 600 },
    ]);
  });

  it("keeps disk files but drops a copy's source variables and labels", async () => {
    const boat = new FakeBoat(undefined, true);
    const { sandboxId } = await boat.create({ ...workspace, key: "source", name: "source", env: { ONLY_ON_SOURCE: "yes" } });
    boat.write(sandboxId, "/home/user/.npmrc", "fixture");
    await boat.stop(sandboxId);
    await boat.inspect(sandboxId);
    const fork = await boat.fork(sandboxId, { ...backup, key: "fork", ttlSeconds: 600 });
    expect(boat.machine(fork.sandboxId)).toMatchObject({ env: {}, noEnv: true, keepFiles: true,
      labels: { "zeros-kind": "backup-copy" } });
    expect(boat.machine(fork.sandboxId)!.env).toEqual({});
    expect(boat.machine(fork.sandboxId)!.files.get("/home/user/.npmrc")).toBe("fixture");
  });

  it("wakes an old disk in place with its files on both size changes", async () => {
    const boat = new FakeBoat();
    const { sandboxId } = await boat.create({ ...workspace, key: "source", name: "old", env: {} });
    const file = "/home/user/uncommitted.txt";
    boat.write(sandboxId, file, "local edits");
    const request = vi.fn(async (path: string, input?: { body?: unknown }) => {
      expect(path).toBe(`/sandboxes/${sandboxId}/resume`);
      const body = input?.body as { ttlSeconds: number };
      await boat.resume(sandboxId, body.ttlSeconds);
      return { ok: true };
    });
    const compute = new BoatCloudV2Compute({ request });
    for (const size of ["large", "default"] as const) {
      await boat.stop(sandboxId);
      await boat.inspect(sandboxId);
      await compute.resume(sandboxId, undefined, size);
      expect(request.mock.lastCall![1]?.body).toEqual({ ttlSeconds: 86400, type: size });
      expect(boat.machine(sandboxId)!.files.get(file)).toBe("local edits");
    }
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("labels a resumed machine separately without changing its environment", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat, "default", undefined, { channel: "production" });
    boat.request.mockResolvedValueOnce({}).mockResolvedValueOnce({ sandbox: { id: "bx_source12", labels: {} } });
    await compute.resume("bx_source12");
    await compute.label("bx_source12", workspace);
    expect(boat.request.mock.calls).toEqual([
      ["/sandboxes/bx_source12/resume", { method: "POST", body: { ttlSeconds: 86400 } }],
      ["/sandboxes/bx_source12", { method: "GET" }],
      ["/sandboxes/bx_source12", { method: "PATCH", body: { labels: {
        "zeros-channel": "production", "zeros-kind": "workspace", "zeros-organization": "org-1", "zeros-workspace": "ws-1",
      } } }],
    ]);
  });

  it("leaves an existing request label and all other labels intact on wake", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    boat.request.mockResolvedValueOnce({ sandbox: { id: "bx_source12", labels: { "zeros-request": "opaque", other: "value" } } });
    await compute.label("bx_source12", workspace);
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/sandboxes/bx_source12", { method: "GET" });
  });

  it("retries each preview workspace's create and fork with one Boat receipt per action and lease", async () => {
    const boat = client();
    const receipts = new Map<string, string>();
    boat.request.mockImplementation(async (_path, { idempotencyKey }) => {
      if (!receipts.has(idempotencyKey)) receipts.set(idempotencyKey, `bx_fixture${receipts.size}`);
      return { sandbox: { id: receipts.get(idempotencyKey) } };
    });
    for (const lease of ["0123456789ab", "fedcba987654"]) {
      const scope = `zeros-dev-ab12cd34-${lease}`;
      const compute = new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", previewScope: scope });
      const input = { ...workspace, key: "same-workspace", name: `${scope}-ws-12345678`, env: {} };
      const created = await compute.create(input);
      expect(await compute.create(input)).toEqual(created);
      const fork = { ...backup, key: "same-workspace-fork", ttlSeconds: 600 };
      const forked = await compute.fork(created.sandboxId, fork);
      expect(await compute.fork(created.sandboxId, fork)).toEqual(forked);
    }
    expect(receipts.size).toBe(4);
    for (const index of [0, 2, 4, 6]) {
      expect(boat.request.mock.calls[index]).toEqual(boat.request.mock.calls[index + 1]);
      expect(boat.request.mock.calls[index]![1].body.labels["zeros-channel"]).toMatch(/^zeros-dev-ab12cd34-/);
    }
  });

  it.each(["create", "fork"])("recovers a %s across a setting change by its exact request label", async action => {
    const fetcher = vi.fn<typeof fetch>();
    const client = new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher });
    const before = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha" });
    const after = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha", cleanMachines: true });
    const request = (compute: BoatCloudV2Compute) => action === "create"
      ? compute.create({ ...workspace, name: "machine", key: "first-request", env: {} })
      : compute.fork("bx_source12", { ...backup, key: "first-request", ttlSeconds: 600 });
    fetcher.mockResolvedValueOnce(Response.json({ ok: true, sandbox: { id: "bx_child123" } }));
    const receipt = await request(before);
    const { labels } = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    const machine = { id: receipt.sandboxId, name: action === "create" ? "machine" : "machine fork", labels };
    const conflict = () => Response.json({ ok: false, code: "idempotency_key_reused" }, { status: 409 });
    const list = (sandboxes: unknown[], hasMore = false) => Response.json({ ok: true, sandboxes, pageInfo: { hasMore, nextCursor: null } });
    fetcher.mockResolvedValueOnce(conflict()).mockResolvedValueOnce(list([machine]));
    await expect(request(after)).resolves.toEqual(receipt);
    expect(new URL(String(fetcher.mock.calls[2]![0])).searchParams.get("label")).toBe(`zeros-request=${labels["zeros-request"]}`);
    // No name-only match, no second key, and even a 404 from the lookup is not a create refusal.
    for (const reply of [list([]), list([machine, machine]), list([machine], true), list([{ ...machine, labels: {} }]),
      list([{ ...machine, labels: { ...labels, "zeros-workspace": "different" } }]), Response.json({ ok: false }, { status: 404 })]) {
      fetcher.mockResolvedValueOnce(conflict()).mockResolvedValueOnce(reply);
      await expect(request(after)).rejects.toMatchObject({ code: "provider_idempotency_conflict" });
    }
    const posts = fetcher.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(posts).toHaveLength(8);
    expect(posts.every(([, options]) => new Headers(options?.headers).get("idempotency-key") === "first-request")).toBe(true);
  });

  it("recovers an unlabelled create only after a single, unclaimed, exact match appears", async () => {
    const fetcher = vi.fn<typeof fetch>(), unclaimed = vi.fn(async () => true), warn = vi.fn();
    const client = new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher });
    const compute = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha", unclaimed, warn });
    const input = { ...workspace, name: "legacy-name", key: "old-key", env: {}, requestedAt: "2026-12-25T12:00:00.000Z" };
    const candidate = { name: input.name, id: "bx_child123", labels: {}, createdAt: "2026-12-25T12:00:01.000Z" };
    const page = (sandboxes: unknown[]) => Response.json({ ok: true, sandboxes, pageInfo: { hasMore: false } });
    const attempt = (machines: unknown[]) => {
      fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "idempotency_key_reused" }, { status: 409 }))
        .mockResolvedValueOnce(page([])).mockResolvedValueOnce(page(machines));
      return compute.create(input);
    };
    for (const machines of [[], [{ ...candidate, createdAt: "2026-12-25T11:59:59.000Z" }], [{ ...candidate, name: "legacy-name-other" }],
      [{ ...candidate, labels: { "zeros-request": "different" } }], [candidate, { ...candidate, id: "bx_sibling1" }]]) {
      await expect(attempt(machines)).rejects.toMatchObject({ code: "provider_idempotency_conflict" });
    }
    expect(unclaimed).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledOnce();
    unclaimed.mockResolvedValueOnce(false);
    await expect(attempt([candidate])).rejects.toMatchObject({ code: "provider_idempotency_conflict" });
    await expect(attempt([candidate])).resolves.toEqual({ sandboxId: candidate.id });
    expect(unclaimed).toHaveBeenCalledWith(candidate.id);
    const posts = fetcher.mock.calls.filter(([, options]) => options?.method === "POST");
    expect(posts).toHaveLength(7);
    expect(posts.every(([, options]) => new Headers(options?.headers).get("idempotency-key") === input.key)).toBe(true);
  });

  it("never adopts a same-name sibling of a fork, even when its own receipt appears late", async () => {
    const fetcher = vi.fn<typeof fetch>(), warn = vi.fn();
    const client = new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher });
    const compute = new BoatCloudV2Compute(client, undefined, undefined, { channel: "alpha", unclaimed: async () => true, warn });
    const request = () => compute.fork("bx_source12", { ...backup, name: "same fork", key: "same-key", ttlSeconds: 600 });
    const conflict = () => Response.json({ ok: false, code: "idempotency_key_reused" }, { status: 409 });
    const page = (sandboxes: unknown[]) => Response.json({ ok: true, sandboxes, pageInfo: { hasMore: false } });
    fetcher.mockResolvedValueOnce(conflict()).mockResolvedValueOnce(page([]));
    await expect(request()).rejects.toMatchObject({ code: "provider_idempotency_conflict" });
    expect(fetcher).toHaveBeenCalledTimes(2);
    const { labels } = JSON.parse(String(fetcher.mock.calls[0]![1]?.body));
    const match = { id: "bx_child123", name: "same fork", labels };
    fetcher.mockResolvedValueOnce(conflict()).mockResolvedValueOnce(page([match, { ...match, id: "bx_sibling1" }]));
    await expect(request()).rejects.toMatchObject({ code: "provider_idempotency_conflict" });
    expect(warn).toHaveBeenCalledOnce();
    fetcher.mockResolvedValueOnce(conflict()).mockResolvedValueOnce(page([match]));
    await expect(request()).resolves.toEqual({ sandboxId: match.id });
    expect(fetcher.mock.calls.map(([, options]) => options?.method)).toEqual(["POST", "GET", "POST", "GET", "POST", "GET"]);
  });

  it("carries a runtime handoff cancellation through the actual command request without replay", async () => {
    const stop = new AbortController();
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      entered();
      await new Promise<void>((resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        void held.then(resolve);
      });
      return Response.json({ exitCode: 0, stdout: "activation-recorded" });
    });
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    let settled = false;
    const pending = compute.execLong("bx_abc12345", "true", 15, undefined, stop.signal).catch(() => { settled = true; });
    try {
      await waiting; stop.abort();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 100 });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { release(); await pending; }
  });

  it("polls a detached command soon after it starts, backing off to five seconds", async () => {
    // Hydrating a checkout an image already holds finishes in milliseconds; a
    // flat five-second first poll made every such create wait for it.
    const boat = client(), sleeps: number[] = [];
    let polls = 0;
    boat.request.mockImplementation(async (_route: string, args: { body: { command: string } }) =>
      args.body.command.includes("echo started") ? { exitCode: 0, stdout: "started\n" }
        : args.body.command.includes("echo running") ? { exitCode: 0, stdout: ++polls < 7 ? "running\n" : "0\n" }
          : { exitCode: 0, stdout: "" });
    const compute = new BoatCloudV2Compute(boat, "default", async ms => { sleeps.push(ms); });
    expect(await compute.execLong("bx_abc12345", "true", 900)).toMatchObject({ exitCode: 0, timedOut: false });
    expect(sleeps).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000]);
  });

  it("keeps waiting for a detached command when a status poll times out, fails or reads nothing", async () => {
    // Only a recorded exit status ends a job: an unanswered poll on a busy VM
    // must not report failure or delete the files of a job that still runs.
    const boat = client(), commands: string[] = [];
    let polls = 0;
    boat.request.mockImplementation(async (_route: string, args: { body: { command: string } }) => {
      commands.push(args.body.command);
      if (args.body.command.includes("echo started")) return { exitCode: 0, stdout: "started\n" };
      if (!args.body.command.includes("echo running")) return { exitCode: 0, stdout: "" };
      polls++;
      return polls === 2 ? { exitCode: null, stdout: "", timedOut: true } : polls === 3 ? { exitCode: 1, stdout: "" }
        : polls === 4 ? { exitCode: 0, stdout: "" } : { exitCode: 0, stdout: polls < 6 ? "running\n" : "0\n" };
    });
    const compute = new BoatCloudV2Compute(boat, "default", async () => {});
    expect(await compute.execLong("bx_abc12345", "git clone fixture", 900)).toMatchObject({ exitCode: 0, timedOut: false });
    expect(polls).toBe(6);
    expect(commands.filter(command => command.includes("rm -f")).length).toBe(1);
  });

  it("delivers bounded command input separately from every executable argument", async () => {
    const boat = client();
    boat.request.mockImplementation(async (route: string) => route.endsWith("/files")
      ? { ok: true, success: true, type: "file.written" }
      : { exitCode: 0, stdout: "done" });
    const compute = new BoatCloudV2Compute(boat);
    const input = "synthetic-command-input-canary\n";
    await compute.execLong("bx_abc12345", "bash -c 'cat >/dev/null'", 60, input);
    expect(boat.request.mock.calls.find(([route]) => route.endsWith("/files"))?.[1].body.content).toBe(input);
    const commands = boat.request.mock.calls.filter(([route]) => route.endsWith("/commands")).map(([, args]) => args.body.command);
    expect(commands.length).toBeGreaterThanOrEqual(3);
    expect(commands.join("\n")).not.toContain(input.trim());
    expect(commands.join("\n")).not.toContain(Buffer.from(input).toString("base64"));
    expect(commands[0]).toContain("umask 077");
    expect(commands[1]).toMatch(/exec 3<.*rm -f.*<&3/s);
    expect(commands.at(-1)).toContain("rmdir");
  });

  it("writes a file in one request, and keeps its content out of the error when Boat did not take it", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat), content = "synthetic-file-canary\n";
    boat.request.mockResolvedValueOnce({ ok: true, success: true, type: "file.written" });
    await compute.writeFile("bx_abc12345", "/tmp/fixture/tokens", content);
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/sandboxes/bx_abc12345/files", { method: "PUT", body: { path: "/tmp/fixture/tokens", content, encoding: "utf8" } });
    for (const reply of [{ success: false, content }, null]) {
      boat.request.mockResolvedValueOnce(reply);
      const error = await compute.writeFile("bx_abc12345", "/tmp/fixture/tokens", content).catch((failure: Error) => failure) as Error;
      expect(error).toBeInstanceOf(Error); expect(`${error.message}${error.stack}${JSON.stringify(error)}`).not.toContain("synthetic-file-canary");
    }
  });

  it("renews the existing sandbox lease with a bounded TTL and never allocates another VM", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    await compute.extendLease("bx_abc12345", 86_400);
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/sandboxes/bx_abc12345", { method: "PATCH", body: { ttlSeconds: 86_400 } });
    for (const ttl of [0, -1, 1.5, NaN, 86_401]) await expect(compute.extendLease("bx_abc12345", ttl)).rejects.toThrow("Invalid Boat lease");
    expect(boat.request).toHaveBeenCalledTimes(1);
  });

  it("hosts only a protected localhost port and splits its token from the saved URL", async () => {
    const fetcher = vi.fn(async () => Response.json({ type: "sandbox.host", url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    for (let i = 0; i < 2; i++) expect(await compute.hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" }))
      .toEqual({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ port: 41783, localhost: true, title: "Zeros worker" });
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("idempotency-key")).toBe(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("idempotency-key"));
  });

  it("accepts the route Boat returns with a generation beside the token and keeps neither in the saved URL", async () => {
    // Boat's reply since 2026-11-25: `?_token=…&_generation=1`. Refusing it failed every wake with worker_boot_timeout.
    const boat = client();
    boat.request.mockResolvedValue({ ok: true, type: "port.hosted", success: true, port: 41783,
      url: "https://box-node-8ab11300717b6734-41783.on.boat.dev?_token=synthetic-port-token&_generation=1", isProtected: true, access: "private", localhost: true });
    expect(await new BoatCloudV2Compute(boat).hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" }))
      .toEqual({ url: "https://box-node-8ab11300717b6734-41783.on.boat.dev", token: "synthetic-port-token" });
    boat.request.mockResolvedValue({ url: "https://fixture-41783.on.boat.dev/?_generation=2&_future=a&_token=synthetic-port-token", isProtected: true, access: "private", localhost: true });
    expect(await new BoatCloudV2Compute(boat).hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" }))
      .toEqual({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
  });

  it("replays a route repair under its durable key rather than the wake's cached host request", async () => {
    const fetcher = vi.fn(async () => Response.json({ type: "sandbox.host", url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    const key = "bx_abc12345:host:41783:recovery:00000000-0000-4000-8000-000000000001";
    await compute.hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" });
    for (let i = 0; i < 2; i++) await compute.hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker", key });
    const keys = fetcher.mock.calls.map(call => new Headers(call[1]?.headers).get("idempotency-key"));
    expect(keys).toEqual(["bx_abc12345:host:41783", key, key]);
  });

  it("refuses an unprotected or foreign host URL without exposing the token in its error", async () => {
    for (const response of [
      { url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "public", isProtected: false, localhost: true },
      { url: "https://foreign.example.test/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true },
      { url: "https://fixture-41783.on.boat.dev/", access: "private", isProtected: true, localhost: true },
      { url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token&_token=other-port-token", access: "private", isProtected: true, localhost: true },
    ]) {
      const boat = client(); boat.request.mockResolvedValue(response);
      const refused = new BoatCloudV2Compute(boat).hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" });
      await expect(refused).rejects.toThrow("Invalid private worker route");
      // A closed code of its own: unlabelled, the lifecycle logged it as provider_request_failed.
      await expect(refused).rejects.toMatchObject({ code: "provider_route_invalid" });
      await expect(refused).rejects.not.toThrow("synthetic-port-token");
    }
  });

  it("forks a stopped VM under the attempt's key, with no environment and no process tracer, and names only the new VM", async () => {
    for (const reply of [{ sandbox: { id: "bx_fork1234" } }, { sandboxId: "bx_fork1234" }, { sandbox: { id: "bx_fork1234" }, sandboxId: "bx_fork1234" }]) {
      const boat = client(); boat.request.mockResolvedValue(reply);
      expect(await new BoatCloudV2Compute(boat, undefined, undefined, { channel: "alpha", cleanMachines: true }).fork("bx_abc12345", { ...backup, key: "checkpoint:w:a", name: "zeros-alpha-ws-c1", ttlSeconds: 3600 }))
        .toEqual({ sandboxId: "bx_fork1234" });
      expect(boat.request).toHaveBeenCalledExactlyOnceWith("/sandboxes/bx_abc12345/fork", { method: "POST", idempotencyKey: "checkpoint:w:a",
        body: { type: "default", name: "zeros-alpha-ws-c1", ttlSeconds: 3600, env: {}, monitoring: false, noEnv: true, keepFiles: true,
          labels: { "zeros-channel": "alpha", "zeros-kind": "backup-copy", "zeros-workspace": "ws-1", "zeros-organization": "org-1", "zeros-request": expect.stringMatching(/^[a-f0-9]{64}$/) } } });
    }
    for (const reply of [{}, { sandbox: { id: "bx_abc12345" } }, { sandbox: { id: "bx_fork1234" }, sandboxId: "bx_other123" }, { sandboxId: "not-a-vm" }]) {
      const boat = client(); boat.request.mockResolvedValue(reply);
      await expect(new BoatCloudV2Compute(boat).fork("bx_abc12345", { ...backup, key: "k", name: "n", ttlSeconds: 3600 })).rejects.toThrow();
    }
    const boat = client();
    for (const ttl of [0, 86_401]) await expect(new BoatCloudV2Compute(boat).fork("bx_abc12345", { ...backup, key: "k", name: "n", ttlSeconds: ttl })).rejects.toThrow("Invalid Boat lease");
    await expect(new BoatCloudV2Compute(boat).fork("../x", { ...backup, key: "k", name: "n", ttlSeconds: 60 })).rejects.toThrow("Invalid Boat sandbox id");
    expect(boat.request).not.toHaveBeenCalled();
  });

  it("leaves the name out when none is given, and reads a VM's name and state", async () => {
    const boat = client(); boat.request.mockResolvedValue({ sandbox: { id: "bx_fork1234" } });
    await new BoatCloudV2Compute(boat).fork("bx_abc12345", { ...backup, key: "k", ttlSeconds: 60 });
    expect(boat.request.mock.calls[0]![1].body).not.toHaveProperty("name");
    const inspect = client();
    inspect.request.mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345", name: "zeros-alpha-ws-6f2b7c1e", state: "archived", stoppedAt: "2026-11-18T12:50:11.033Z", extra: 1 } })
      .mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345", state: "archiving" } })
      .mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345" } });
    const compute = new BoatCloudV2Compute(inspect);
    // When Boat stopped it: provider-stop.ts records it for the Boat report.
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: "zeros-alpha-ws-6f2b7c1e", state: "archived", stoppedAt: new Date("2026-11-18T12:50:11.033Z") });
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: null, state: "archiving", stoppedAt: null });
    await expect(compute.inspect("bx_abc12345")).rejects.toThrow();
    expect(inspect.request).toHaveBeenCalledWith("/sandboxes/bx_abc12345", { method: "GET" });
  });

  it("reads how far a start is and what a stop is doing, and leaves out what it can't read", async () => {
    const read = async (sandbox: object) => {
      const boat = client(); boat.request.mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345", state: "running", ...sandbox } });
      return new BoatCloudV2Compute(boat).inspect("bx_abc12345");
    };
    expect(await read({ hydration: { phase: "hydrating", entriesDone: 83, entriesTotal: 100, percent: 83 }, stop: { id: "st_1", status: "failing", requestedAt: "2027-01-01T02:14:58.000Z", error: "x" } }))
      .toMatchObject({ hydration: "hydrating:83%", stop: { status: "failing", requestedAt: new Date("2027-01-01T02:14:58.000Z") } });
    expect(await read({ stop: { status: "failed", requestedAt: null } })).toMatchObject({ stop: { status: "failed", requestedAt: null } });
    for (const odd of [{}, { hydration: null, stop: null }, { hydration: "later", stop: "later" }, { hydration: { percent: "x" }, stop: { status: 4 } }]) {
      const inspected = await read(odd);
      expect(inspected).not.toHaveProperty("hydration");
      expect(inspected).not.toHaveProperty("stop");
    }
  });

  it("reads a machine's disk: hydrated and its latest snapshot attempt, and drops a malformed field alone", async () => {
    const inspect = client();
    inspect.request.mockResolvedValueOnce({ sandbox: { id: "bx_abc12345", state: "running", hydrated: false,
      lastSnapshotAttemptAt: "2026-11-23T10:32:00.884Z", lastSnapshotStatus: "in_progress", hydration: { phase: "dvol" } } })
      .mockResolvedValueOnce({ sandbox: { id: "bx_abc12345", state: "archived", hydrated: "yes", lastSnapshotAttemptAt: "soon", lastSnapshotStatus: "completed" } });
    const compute = new BoatCloudV2Compute(inspect);
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: null, state: "running", stoppedAt: null, hydrated: false,
      snapshotAttemptAt: new Date("2026-11-23T10:32:00.884Z"), snapshotStatus: "in_progress" });
    // Malformed: that field is absent, the rest is read.
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: null, state: "archived", stoppedAt: null, snapshotStatus: "completed" });
  });

  it("reports Boat's refusal to fork a VM that is still being archived as nothing created", async () => {
    const { BoatForkRefusedError } = await import("./boat-client.js");
    const fetcher = vi.fn(async () => Response.json({ ok: false, type: "sandbox.error", status: 409, code: "fork_failed" }, { status: 409 }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    await expect(compute.fork("bx_abc12345", { ...backup, key: "k", name: "n fork", ttlSeconds: 60 })).rejects.toBeInstanceOf(BoatForkRefusedError);
    // The same code on another route is not a fork refusal.
    await expect(compute.resume("bx_abc12345")).rejects.not.toBeInstanceOf(BoatForkRefusedError);
  });

  it("returns from a snapshot save only once Boat can deploy it", async () => {
    const boat = client();
    boat.request.mockResolvedValueOnce({ snapshot: { status: "saving" } })
      .mockResolvedValueOnce({ snapshot: { status: "saving" } })
      .mockResolvedValueOnce({ snapshot: { status: "ready" } });
    await new BoatCloudV2Compute(boat, "default", async () => {}).saveSnapshot("bx_abc12345", "zeros-alpha-org-v1");
    expect(boat.request).toHaveBeenNthCalledWith(1, "/saved-snapshots", expect.objectContaining({ method: "POST", body: { sandboxId: "bx_abc12345", name: "zeros-alpha-org-v1" } }));
    expect(boat.request).toHaveBeenNthCalledWith(3, "/saved-snapshots/zeros-alpha-org-v1", { method: "GET" });
  });

  it.each([202, 409])("polls a save after HTTP %i without submitting it again", async status => {
    const name = "zeros-alpha-org-v1", sourceSandboxId = "bx_abc12345";
    const answer = (state: string) => ({ ok: true, snapshot: { name, status: state, sourceSandboxId } });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(status === 202 ? answer("saving") :
        { ok: false, type: "sandbox.error", status, code: "save_in_progress" }, { status }))
      .mockResolvedValueOnce(Response.json(answer("saving")))
      .mockResolvedValueOnce(Response.json(answer("ready")));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }),
      "default", async () => {});
    await compute.saveSnapshot(sourceSandboxId, name);
    expect(fetcher.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ["POST", "/api/v1/saved-snapshots"], ["GET", `/api/v1/saved-snapshots/${name}`], ["GET", `/api/v1/saved-snapshots/${name}`],
    ]);
  });

  it("refuses an in-progress save made from a different builder", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: false, code: "save_in_progress" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true, snapshot: { status: "ready", name: "zeros-alpha-org-v1", sourceSandboxId: "bx_other123" } }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    await expect(compute.saveSnapshot("bx_abc12345", "zeros-alpha-org-v1")).rejects.toMatchObject({ code: "computer_snapshot_failed" });
  });

  it("uses the saved name for readiness checks and deletion confirmation", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat), name = "zeros-alpha-org-v1";
    for (const status of ["saving", "failed", "ready"]) {
      boat.request.mockResolvedValue({ snapshot: { name, status } });
      expect(await compute.snapshotExists(name)).toBe(status === "ready");
      expect(await compute.snapshotState(name)).toBe(status === "ready" ? "present" : "unknown");
    }
    await compute.deleteSnapshot(name);
    expect(boat.request.mock.calls.slice(0, 6)).toEqual(Array(6).fill([`/saved-snapshots/${name}`, { method: "GET" }]));
    expect(boat.request).toHaveBeenLastCalledWith(`/saved-snapshots/${name}`, { method: "DELETE", confirmDelete: name });
  });

  it("always submits the current disk, never an earlier save that reused the name", async () => {
    const boat = client();
    boat.request.mockImplementation(async (_path, input) => {
      if (input.method === "POST") throw Object.assign(new Error("name already exists"), { code: "snapshot_name_exists", httpStatus: 409 });
      return { snapshot: { status: "ready" } };
    });
    await expect(new BoatCloudV2Compute(boat).saveSnapshot("bx_newbuild", "zeros-alpha-org-v1")).rejects.toMatchObject({ code: "snapshot_name_exists" });
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/saved-snapshots", { method: "POST", body: { sandboxId: "bx_newbuild", name: "zeros-alpha-org-v1" } });
  });

  it("reads a named snapshot three ways: ready is present, only a 404 is absent, any other status is unknown", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    const answer = (status: string) => ({ snapshot: { name: "zeros-alpha-base-1a2b3c4d5e6f", status, sourceSandboxId: "bx_abc12345", snapshotId: "snap_1",
      type: "named", sizeBytes: 900_000_000, createdAt: "2026-11-01T00:00:00.000Z" } });
    boat.request.mockResolvedValueOnce(answer("ready"));
    expect(await compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).toBe("present");
    boat.request.mockResolvedValueOnce(answer("pending"));
    expect(await compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).toBe("unknown");
    boat.request.mockRejectedValueOnce(Object.assign(new Error("Not found"), { httpStatus: 404, code: "provider_not_found" }));
    expect(await compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).toBe("absent");
    boat.request.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { httpStatus: 503 }));
    await expect(compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).rejects.toThrow();
  });

  it("does not let an incomplete inventory confirm a missing private base", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    for (const partial of [{ partial: true }, { nextCursor: "more" }, { pageInfo: { hasMore: true } }, { truncated: true }]) {
      boat.request.mockResolvedValueOnce({ snapshots: [{ name: "other", status: "ready" }], ...partial });
      expect((await compute.listNamedSnapshots(3000)).partial).toBe(true);
    }
    expect(boat.request).toHaveBeenCalledWith("/saved-snapshots", { method: "GET", timeoutMs: 3000 });
  });

  it("lists saved snapshots with Boat's allowance", async () => {
    const boat = client();
    boat.request.mockResolvedValueOnce({
      snapshots: [{ name: "zeros-alpha-base-1a2b3c4d5e6f", status: "ready", sourceSandboxId: "bx_abc12345", snapshotId: "snap_1", type: "named",
        createdAt: "2026-11-01T00:00:00.000Z", org: "team_x" }],
      allowance: { included: 10, free: 10, used: 12, extra: 2, pricePerExtraMonthlyDollars: 1.68, pricePerExtraDailyDollars: 0.056 },
    });
    expect(await new BoatCloudV2Compute(boat).listNamedSnapshots()).toEqual({
      snapshots: [{ name: "zeros-alpha-base-1a2b3c4d5e6f", status: "ready", createdAt: "2026-11-01T00:00:00.000Z" }],
      allowance: { included: 10, used: 12, extra: 2, pricePerExtraMonthlyDollars: 1.68 },
    });
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/saved-snapshots", { method: "GET" });
    // An allowance Boat leaves out or changes shape reads as unknown; the list itself must parse.
    boat.request.mockResolvedValueOnce({ snapshots: [], allowance: { included: "ten" } });
    expect((await new BoatCloudV2Compute(boat).listNamedSnapshots()).allowance).toBeNull();
    boat.request.mockResolvedValueOnce({ items: [] });
    await expect(new BoatCloudV2Compute(boat).listNamedSnapshots()).rejects.toThrow();
  });

  it("finds a sandbox by exact name, newest first, without reading past its creation window", async () => {
    const boat = client();
    const at = (minutes: number) => new Date(Date.UTC(2026, 9, 24, 12, minutes)).toISOString();
    boat.request
      .mockResolvedValueOnce({ sandboxes: [{ id: "bx_other111", name: "zeros-alpha-ws-x", createdAt: at(50) }], pageInfo: { hasMore: true, nextCursor: "c/2" } })
      .mockResolvedValueOnce({ sandboxes: [{ id: "bx_found111", name: "zeros-alpha-ws-r1", createdAt: at(40) }], pageInfo: { hasMore: false, nextCursor: null } });
    const compute = new BoatCloudV2Compute(boat);
    expect(await compute.findSandbox("zeros-alpha-ws-r1", new Date(at(30)))).toBe("bx_found111");
    expect(boat.request.mock.calls.map(([path]) => path)).toEqual(["/sandboxes?limit=200&sort=desc", "/sandboxes?limit=200&sort=desc&cursor=c%2F2"]);
    boat.request.mockReset().mockResolvedValueOnce({ sandboxes: [{ id: "bx_same111", name: "zeros-alpha-ws-r1", createdAt: at(10) }], pageInfo: { hasMore: true, nextCursor: "c" } });
    // Older than the attempt: never another attempt's VM, and no further pages.
    expect(await compute.findSandbox("zeros-alpha-ws-r1", new Date(at(30)))).toBeNull();
    expect(boat.request).toHaveBeenCalledTimes(1);
  });

  it("reports a failed save", async () => {
    const boat = client();
    boat.request.mockResolvedValueOnce({ snapshot: { status: "saving" } }).mockResolvedValueOnce({ snapshot: { status: "failed" } });
    await expect(new BoatCloudV2Compute(boat, "default", async () => {}).saveSnapshot("bx_abc12345", "zeros-alpha-org-v1"))
      .rejects.toMatchObject({ code: "computer_snapshot_failed" });
  });
});
