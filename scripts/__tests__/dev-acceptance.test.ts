import { spawnSync } from "node:child_process";
import { constants, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { acceptDev, Unverified } from "../dev-acceptance/run.mjs";
import { fixtureGateway } from "../dev-acceptance/gateway.mjs";
import { joinWithInvite } from "../dev-acceptance/native.mjs";
import { confirmReadCycle, requestChatWrites } from "../dev-acceptance/renderer-p0.cjs";
import { observeTurn } from "../dev-acceptance/renderer-runtime.cjs";

const revision = { branch: "zeros/ab12cd34", commit: "a".repeat(40) };
const id = "te123st4";
const slot = "zd-" + id, lease = "0123456789ab";
const preview = { id, branch: revision.branch, commit_sha: revision.commit, mode: "standard",
  provisioning_configured: true, railway_slot: slot, lease_generation: "01234567-89ab-4000-8000-000000000000",
  url: `https://dev-api.zeros.build/p/${slot}/${lease}/` };
const deletedAt = "2026-12-01T21:00:00.000Z";
const sweepIdentity = { branch: revision.branch, commit: revision.commit, slot, lease, deleted_at: deletedAt };
const sweepEnvelope = { tool: "zeros_dev_status", environment: "dev", id, status: "deleted", ...sweepIdentity };
const downReceipt = { ...preview, lease_generation: null, status: "deleted", deleted_at: deletedAt,
  receipt: [{ state: "deleted", name: "private-resource" }] };
const zero = { status: "verified", remaining: 0, orphaned: 0 };
const verifiedSweep = Object.fromEntries(["railway", "planetscale", "boat", "r2", "github", "workos"].map(name => [name, zero]));

it("selects the full scenario offline and requires its own workspace and organization", () => {
  const cli = fileURLToPath(new URL("../dev-acceptance.mjs", import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, "--full-e2e", ...args], { encoding: "utf8" });
  const offline = run("--cloud-workspace", "fixture title");
  expect(offline.status).toBe(2);
  expect(JSON.parse(offline.stdout)).toMatchObject({ scenario: "full", status: "unverified",
    steps: { whoami: { reason: "live_dev_run_not_requested" } } });
  expect(run().status).toBe(1);
  expect(run("--cloud-workspace", "fixture title", "--cloud-organization", "fixture owner").status).toBe(1);
});

it("requires an explicit live interactive session and refuses ambiguous credentials before browser startup", () => {
  const cli = fileURLToPath(new URL("../dev-acceptance.mjs", import.meta.url));
  const run = (...flags: string[]) => spawnSync(process.execPath, [cli, "--dev-sign-in", ...flags], {
    encoding: "utf8", env: { ...process.env, ZEROS_DEV_ACCEPTANCE_ACCESS_TOKEN: "test-only" },
  });
  expect(run().stderr).toContain("--dev-sign-in requires --live");
  const ambiguous = run("--live");
  expect(ambiguous.status).toBe(1);
  expect(ambiguous.stderr).toContain("Choose one Dev connection");
  expect(ambiguous.stderr).not.toContain("test-only");
});

function scenario(full = false) {
  const calls: string[] = [];
  const fixture = { email: "zd-test-1@zeros.build", password: "only-a-synthetic-fixture" };
  const health = vi.fn(async () => ({ ok: true, development: { kind: "preview", id, slot, lease, commit: revision.commit } }));
  const home = vi.fn(async () => {}), cloud = vi.fn(async () => {}), stop = vi.fn(async () => {}), close = vi.fn(async () => {});
  const launch = vi.fn(async (_target: unknown, pair: unknown) => {
    expect(pair).toEqual(fixture);
    return { home, cloud, close: stop };
  });
  const providerSweep = vi.fn(async (): Promise<object> => ({ railway: zero, planetscale: zero }));
  const sweepResponse = vi.fn(async (): Promise<object> =>
    ({ ...sweepEnvelope, providers: await providerSweep() }));
  const call = vi.fn(async (name: string, args: Record<string, unknown>, _signal?: AbortSignal) => {
    calls.push(name);
    if (name !== "whoami") expect(args.environment).toBe("dev");
    switch (name) {
      case "whoami":
        return { principal: "private-caller", kind: "user", environments: ["dev"], grants: { dev: [
          "zeros_dev_up", "zeros_dev_status", "zeros_dev_down", "workos_dev_sign_in_credential", "zeros_dev_grant", "zeros_dev_github_assign", "zeros_dev_agent_keys_register",
        ] } };
      case "zeros_dev_up":
        expect(args).toMatchObject(revision);
        return preview;
      case "zeros_dev_status":
        expect(args.id).toBe(id);
        if (args.sweep) {
          expect(args.sweep).toEqual(sweepIdentity);
          expect(_signal).toBeUndefined();
          return sweepResponse();
        }
        return { ...preview, status: "ready", prompt_delivery: full };
      case "workos_dev_sign_in_credential": {
        expect(args.preview_id).toBe(id);
        const key = createPublicKey({ key: Buffer.from(args.public_key as string, "base64url"), format: "der", type: "spki" });
        const encrypted_password = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
          Buffer.from(fixture.password)).toString("base64url");
        return { preview_id: id, email: args.fixture === "b" ? "zd-test-2@zeros.build" : fixture.email, encrypted_password };
      }
      case "zeros_dev_down":
        expect(args.id).toBe(id);
        expect(_signal).toBeUndefined();
        return downReceipt;
      default: throw new Error("Unexpected call");
    }
  });
  const connect = async () => ({ call, close });
  return { fixture, calls, call, launch, health, home, cloud, stop, providerSweep, sweepResponse,
    options: { revision, connect, launch, health } };
}

it("verifies the exact preview, decrypts its synthetic fixture, and reports redacted teardown evidence", async () => {
  const s = scenario();
  const report = await acceptDev({ ...s.options, cloudWorkspace: "Cloud fixture", cloudOrganization: "Fixture organization" });
  expect(s.calls).toEqual(["whoami", "zeros_dev_up", "zeros_dev_status", "workos_dev_sign_in_credential",
    "zeros_dev_status", "zeros_dev_down", "zeros_dev_status"]);
  expect(s.call.mock.calls[1]![1]).not.toHaveProperty("prompt_delivery");
  expect(s.home).toHaveBeenCalledOnce();
  expect(s.cloud).toHaveBeenCalledWith("Cloud fixture", "Fixture organization");
  expect(s.stop).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "unverified", steps: { home: { status: "passed" }, cloud: { status: "passed" } },
    receipts: { down: { preview_id: id, status: "deleted", deleted: 1 }, sweep: { status: "unverified",
      providers: { railway: zero, planetscale: zero, boat: { status: "unverified" }, r2: { status: "unverified" },
        github: { status: "unverified" }, workos: { status: "unverified" } } } } });
  expect(JSON.stringify(report)).not.toMatch(/private-|synthetic-fixture|zd-test-|internal\.zeros|89ab/);
});

it("passes sweep only when all six complete inventories prove zero", async () => {
  const s = scenario();
  s.providerSweep.mockResolvedValue(verifiedSweep);
  const report = await acceptDev(s.options);
  expect(report).toMatchObject({ status: "passed", receipts: { sweep: { status: "passed", providers: verifiedSweep } } });
});

it("fails on a verified orphan even when another provider is unverified and strips extra detail", async () => {
  const s = scenario();
  s.providerSweep.mockResolvedValue({
    railway: { status: "verified", remaining: 1, orphaned: 1, name: "private-orphan" },
    planetscale: { status: "verified", remaining: 0, orphaned: 1 },
    unrelated: { status: "verified", remaining: 1, orphaned: 1 },
  });
  const report = await acceptDev(s.options);
  expect(report).toMatchObject({ status: "failed", receipts: { sweep: { status: "failed",
    providers: { railway: { status: "verified", remaining: 1, orphaned: 1 }, planetscale: { status: "unverified" } } } } });
  expect(JSON.stringify(report)).not.toMatch(/private-|unrelated|0123456789ab/);
});

it("rejects sweep evidence from a different deletion and keeps inventory unverified", async () => {
  const s = scenario();
  s.sweepResponse.mockResolvedValue({ ...sweepEnvelope, lease: "ffffffffffff", providers: verifiedSweep });
  const report = await acceptDev(s.options);
  expect(report).toMatchObject({ status: "failed", receipts: { sweep: { status: "failed",
    providers: { railway: { status: "unverified" } } } } });
});

it("skips inventory reads after an incomplete deletion receipt", async () => {
  const s = scenario();
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    name === "zeros_dev_down" ? { ...downReceipt, receipt: [{ state: "created" }] } : s.call(name, args, signal);
  const report = await acceptDev({ ...s.options, timeout: 0, connect: async () => ({ call, close: async () => {} }) });
  expect(s.sweepResponse).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: "failed", steps: { down: { status: "failed" }, sweep: { status: "unverified" } } });
});

it.each(["tool error", "transport rejection", "legacy status"])("keeps sweep unverified after a %s", async (failure) => {
  const s = scenario();
  if (failure === "legacy status") {
    s.sweepResponse.mockResolvedValue({ ...downReceipt, tool: "zeros_dev_status", environment: "dev" });
  } else {
    s.sweepResponse.mockRejectedValue(failure === "tool error" ? new Unverified() : new Error("private transport failure"));
  }
  const report = await acceptDev(s.options);
  expect(s.sweepResponse).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "unverified", steps: { down: { status: "passed" }, sweep: { status: "unverified" } },
    receipts: { sweep: { providers: { railway: { status: "unverified" } } } } });
});

it("rejects a deletion receipt for a different slot before reading inventory", async () => {
  const s = scenario();
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
    name === "zeros_dev_down" ? { ...downReceipt, railway_slot: "zd-2" } : s.call(name, args, signal);
  const report = await acceptDev({ ...s.options, connect: async () => ({ call, close: async () => {} }) });
  expect(s.sweepResponse).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: "failed", receipts: { down: { status: "unverified" }, sweep: { status: "unverified" } } });
});

function fullScenario() {
  const s = scenario(true);
  const phases: string[] = [];
  const fixture = { workspaceId: "00000000-0000-4000-8000-000000000001", repositoryId: "19", repository: "zeros-dev-tester-1/zd-fixture-1",
    branch: `zd-${id}-00000000000000000000000000000001`, baseBranch: "main",
    models: { claude: "claude-haiku", codex: "gpt-mini", cursor: "composer-mini" } };
  const desktop = {
    home: s.home, close: s.stop,
    proGrant: vi.fn(async () => { phases.push("pro-grant"); }),
    organization: vi.fn(async () => {
      phases.push("organization");
      return { id: "private-org-id", name: "private-org-name" };
    }),
    sharedWorkspace: vi.fn(async () => "private-workspace"),
    measureP0: vi.fn(async () => {
      phases.push("p0");
      return { convergenceMs: 120, pushes: { a: 2, b: 3 }, writes: 3, stable: true, timedOut: false };
    }),
    stream: vi.fn(async (_workspace, provider, model) => {
      phases.push(`stream:${provider}:${model}`);
      return { chatId: "private-chat", marker: "private-prompt-marker" };
    }),
    reconnect: vi.fn(async () => { phases.push("reconnect"); }),
    ...Object.fromEntries(["editFile", "terminal", "commit", "push", "openPr", "closePr"]
      .map(name => [name, vi.fn(async () => { phases.push(name); })])),
  };
  const gateway = {
    call: s.call, close: async () => {},
    fullFixtures: vi.fn(async (_id, issue) => [await issue({ fixture: "a" }), await issue({ fixture: "b" })]),
    grantPro: vi.fn(async () => {}),
    seedSharedWorkspace: vi.fn(async () => fixture),
  };
  const options = { ...s.options, full: true, paid: true, main: revision.commit, cloudWorkspace: "private-workspace-title",
    connect: async () => gateway,
    launch: vi.fn(async (_target, credentials) => {
      expect(credentials.map((user: { email: string }) => user.email)).toEqual(["zd-test-1@zeros.build", "zd-test-2@zeros.build"]);
      return desktop;
    }) };
  return { s, phases, desktop, options, gateway, fixture };
}

it.each([{ paid: false }, { main: "b".repeat(40) }])("requires spending consent and the main revision before provisioning (%j)", async change => {
  const s = fullScenario();
  const report = await acceptDev({ ...s.options, ...change });
  expect(report.status).toBe("unverified");
  expect(s.s.calls).not.toContain("zeros_dev_up");
});

it("rejects a lease replacement with the same routing prefix before issuing fixtures", async () => {
  const s = fullScenario();
  const call = s.gateway.call;
  const report = await acceptDev({ ...s.options, connect: async () => ({ ...s.gateway, call: async (...args) => {
    const result = await call(...args);
    return args[0] === "zeros_dev_status" ? { ...result, lease_generation: preview.lease_generation.slice(0, -1) + "1" } : result;
  } }) });
  expect(report.steps.ready.status).toBe("failed");
  expect(s.s.calls).not.toContain("workos_dev_sign_in_credential");
  expect(s.s.calls).not.toContain("zeros_dev_down");
});

it("runs two actors independently of Home and closes the fixture PR before shutdown", async () => {
  const s = fullScenario();
  const report = await acceptDev(s.options);
  expect(s.s.call.mock.calls.find(([name]) => name === "zeros_dev_up")?.[1]).toMatchObject({ prompt_delivery: true });
  expect(s.gateway.grantPro).toHaveBeenCalledOnce();
  expect(s.desktop.home).not.toHaveBeenCalled();
  expect(s.gateway.seedSharedWorkspace).toHaveBeenCalledWith(expect.objectContaining({ id, organizationId: "private-org-id" }));
  expect(s.phases).toEqual(["pro-grant", "organization", "p0", "stream:claude:claude-haiku", "stream:codex:gpt-mini", "reconnect", "stream:cursor:composer-mini",
    "editFile", "terminal", "commit", "push", "openPr", "closePr"]);
  expect(report).toMatchObject({ scenario: "full", status: "unverified",
    steps: { claude: { status: "passed" }, pr_close: { status: "passed" }, p0_counters: { status: "passed" } },
    receipts: { p0: { thresholds: { convergenceMs: 5000, pushesPerDesktop: 3, writes: 3, settlingMs: 310 },
      measured: { convergenceMs: 120, pushes: { a: 2, b: 3 }, writes: 3, stable: true } } } });
  expect(JSON.stringify(report)).not.toMatch(/private-|zd-test-|synthetic-fixture|zd-fixture-1/);
});

it("marks unavailable gateway features and model evidence while retaining teardown", async () => {
  const s = fullScenario();
  const report = await acceptDev({ ...s.options, connect: async () => ({ call: s.s.call, close: async () => {} }) });
  expect(report.steps.fixture).toMatchObject({ status: "unverified", reason: "two_synthetic_credentials_unavailable" });
  expect(s.options.launch).not.toHaveBeenCalled();
  expect(s.s.calls).toEqual(["whoami"]);
  expect(report.receipts.down.status).toBe("unverified");
  const t = fullScenario();
  t.gateway.seedSharedWorkspace.mockResolvedValue({ ...t.fixture, models: { ...t.fixture.models, cursor: "" } });
  t.desktop.measureP0.mockResolvedValueOnce({ convergenceMs: 120, pushes: { a: 2, b: 3 }, writes: null, stable: true, timedOut: false });
  const partial = await acceptDev(t.options);
  expect(partial.steps.cursor.status).toBe("unverified");
  expect(partial.steps.claude.status).toBe("passed");
  expect(partial.steps.p0_counters.status).toBe("unverified");
  expect(partial.receipts.p0.measured).toEqual({ convergenceMs: 120, pushes: { a: 2, b: 3 }, writes: null, stable: true });
});

it("rejects repeated synthetic identities and tears down their lease", async () => {
  const s = fullScenario();
  s.gateway.fullFixtures.mockImplementation(async (_id, issue) => [await issue({ fixture: "a" }), await issue({ fixture: "a" })]);
  const report = await acceptDev(s.options);
  expect(report.steps.fixture).toMatchObject({ status: "failed", reason: "two_synthetic_credentials_unavailable" });
  expect(s.options.launch).not.toHaveBeenCalled();
  expect(report.steps.down.status).toBe("passed");
});

it("refuses a branch outside the preview scope before probing its chat", async () => {
  const s = fullScenario();
  s.gateway.seedSharedWorkspace.mockResolvedValue({ ...s.fixture, branch: "main" });
  const report = await acceptDev(s.options);
  expect(s.desktop.sharedWorkspace).not.toHaveBeenCalled();
  expect(s.phases).toEqual(["pro-grant", "organization"]);
  expect(s.desktop.measureP0).not.toHaveBeenCalled();
  expect(report.steps.shared_workspace.status).toBe("unverified");
  expect(report.steps.p0_counters.status).toBe("unverified");
  expect(report.steps.down.status).toBe("passed");
});

it("requires confirmed A Pro before creating an organization", async () => {
  const s = fullScenario();
  s.desktop.proGrant.mockRejectedValueOnce(new Unverified());
  const report = await acceptDev(s.options);
  expect(report.steps.pro_grant).toMatchObject({ status: "unverified", reason: "owner_dev_pro_grant_unverified" });
  expect(s.desktop.organization).not.toHaveBeenCalled();
  expect(report.steps.down.status).toBe("passed");
});

it("passes the issued bare token verbatim to B's existing Join dialog", async () => {
  const token = randomBytes(20).toString("base64url");
  const member = vi.fn(async () => true);
  const poll = (probe: () => Promise<unknown>) => probe();
  await expect(joinWithInvite(member, `https://dev-app.zeros.build/invite?token=${token}`, poll)).rejects.toBeInstanceOf(Unverified);
  expect(member).not.toHaveBeenCalled();
  await joinWithInvite(member, token, poll);
  expect(member.mock.calls).toEqual([["open-invite-dialog"], ["fill", { field: "invite", text: token }], ["click", "Join"]]);
});

it("requires a fresh applied read cycle for the exact workspace", async () => {
  const folder = "cloud://fixture-owner/fixture-workspace";
  const entry = { workspace: folder };
  const pullSettled = vi.fn();
  const metrics = { pullSettled };
  let publish!: () => void;
  const publishing = new Promise<void>(resolve => { publish = resolve; });
  const bridge = { readChats: vi.fn(async () => {}), changed: vi.fn(publish) };
  const finished = vi.fn();
  const reading = confirmReadCycle(bridge, entry, folder, metrics).then(finished);
  await publishing;
  expect(bridge.readChats).toHaveBeenCalledWith(entry);
  expect(bridge.changed).toHaveBeenCalledWith(folder, ["chats"]);
  const now = performance.now();
  metrics.pullSettled(now, "superseded", new Map([[folder, now]]));
  metrics.pullSettled(now, "applied", new Map([["other-workspace", now]]));
  metrics.pullSettled(now, "applied", new Map([[folder, -1]]));
  await new Promise(resolve => setImmediate(resolve));
  expect(finished).not.toHaveBeenCalled();
  metrics.pullSettled(now, "applied", new Map([[folder, now]]));
  await reading;
  expect(finished).toHaveBeenCalledWith(true);
  expect(metrics.pullSettled).toBe(pullSettled);
});

it.each([
  { convergenceMs: 5001 }, { pushes: { a: 4, b: 2 } }, { pushes: { a: 1, b: 4 } },
  { writes: 4 }, { stable: false }, { timedOut: true },
])("fails P0 when observation exceeds a per-chat budget (%j)", async overBudget => {
  const s = fullScenario();
  s.desktop.measureP0.mockResolvedValueOnce({
    convergenceMs: 120, pushes: { a: 2, b: 3 }, writes: 3, stable: true, timedOut: false, ...overBudget,
  });
  const report = await acceptDev(s.options);
  expect(report.steps.p0_counters.status).toBe("failed");
  expect(report.steps.down.status).toBe("passed");
});

it.each([
  { writes: null }, { writes: -1 }, { stable: null },
  { pushes: { a: 1, b: undefined }, convergenceMs: null, timedOut: true },
])("leaves P0 unverified when its baseline or device observation is incomplete (%j)", async incomplete => {
  const s = fullScenario();
  s.desktop.measureP0.mockResolvedValueOnce({
    convergenceMs: 120, pushes: { a: 2, b: 3 }, writes: 3, stable: true, timedOut: false, ...incomplete,
  });
  const report = await acceptDev(s.options);
  expect(report.steps.p0_counters.status).toBe("unverified");
});

it("opens and reads an exact-chat observation with the desktop session on its Dev lease URL", async () => {
  const api = preview.url.slice(0, -1);
  const scope = { organizationId: "fixture-org", workspaceId: "fixture-workspace", chatId: "exact-native-chat" };
  const observationId = "00000000-0000-4000-8000-000000000009";
  const accessToken = randomBytes(24).toString("base64url");
  const getSession = vi.fn(async () => ({ access_token: accessToken }));
  const request = vi.fn(async () => Response.json({ writes: 2 }));
  request.mockResolvedValueOnce(Response.json({ writes: 0, observationId }));
  expect(await requestChatWrites("start", scope, api, api, getSession, request)).toBe(observationId);
  expect(await requestChatWrites("read", { ...scope, observationId }, api, api, getSession, request)).toBe(2);
  expect(request.mock.calls).toEqual(["start", "read"].map(action => [
    `${api}/v1/cloud-v2/dev-acceptance/chat-writes`,
    expect.objectContaining({ method: "POST", redirect: "error", cache: "no-store",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ action, ...scope, ...(action === "read" && { observationId }) }) }),
  ]));
  request.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await requestChatWrites("read", { ...scope, observationId }, api, api, getSession, request)).toBeNull();
  request.mockResolvedValueOnce(Response.json({ writes: 0 }));
  expect(await requestChatWrites("read", { ...scope, observationId }, api, api, getSession, request)).toBe(0);

  getSession.mockClear();
  expect(await requestChatWrites("start", scope, api, api.replace(lease, "aaaaaaaaaaaa"), getSession, request)).toBeNull();
  expect(await requestChatWrites("start", scope, "https://api.zeros.build", "https://api.zeros.build", getSession, request)).toBeNull();
  expect(getSession).not.toHaveBeenCalled();
});

it("tries exact PR cleanup when creation might have succeeded before interruption", async () => {
  const s = fullScenario();
  const abort = new AbortController();
  s.desktop.openPr!.mockImplementationOnce(async () => { abort.abort(); throw new Error("private-pr-error"); });
  const report = await acceptDev({ ...s.options, signal: abort.signal });
  expect(report.steps.pr_open.status).toBe("failed");
  expect(s.desktop.closePr).toHaveBeenCalledOnce();
  expect(s.s.stop).toHaveBeenCalledOnce();
  expect(report.steps.down.status).toBe("passed");
});

it("requires live deltas on an exact running turn before its completion", () => {
  const update = (event: unknown, chatId = "chat", executionId = "execution") =>
    ({ chatId, agentId: "claude", executionId, notification: { update: event } });
  const running = update({ sessionUpdate: "turn_state", state: "running", turnId: "turn" });
  const finished = update({ sessionUpdate: "turn_state", state: "completed", turnId: "turn" });
  const delta = { sessionUpdate: "agent_message_chunk", messageId: "message", content: { type: "text", text: "part" } };
  const peers = [observeTurn({ chatId: "chat", provider: "claude" }), observeTurn({ chatId: "chat", provider: "claude" })];
  for (const peer of peers) {
    peer.update(running);
    peer.update(update(delta));
    peer.update(update(delta, "other-chat"));
    peer.update(update(delta, "chat", "other-execution"));
    peer.update(update({ ...delta, textMode: "replace" }));
  }
  peers[0]!.update(update(delta));
  expect(peers.map(peer => peer.result())).toEqual([null, null]);
  for (const peer of peers) peer.update(finished);
  peers[1]!.update(update(delta));
  expect(peers.map(peer => peer.result())).toEqual(["streamed", "missing_delta_or_completion"]);
});

it("rejects a mismatched health lease before sign-in and still tears down", async () => {
  const s = scenario();
  s.health.mockResolvedValue({ ok: true, development: { kind: "preview", id, slot, lease: "ffffffffffff", commit: revision.commit } });
  const report = await acceptDev(s.options);
  expect(s.calls).toEqual(["whoami", "zeros_dev_up", "zeros_dev_status", "zeros_dev_status", "zeros_dev_down", "zeros_dev_status"]);
  expect(s.launch).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: "failed", steps: { ready: { status: "failed" }, down: { status: "passed" } } });
});

it("reports unavailable Dev access without making an admission request", async () => {
  const s = scenario();
  const report = await acceptDev({ ...s.options, connect: async () => { throw new Unverified(); } });
  expect(s.calls).toEqual([]);
  expect(s.launch).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: "unverified", steps: { whoami: { status: "unverified" } },
    receipts: { down: { status: "unverified" }, sweep: { status: "unverified" } } });
});

it.each(["alpha", "production", "service"])("refuses a conflicting %s grant before admission", async kind => {
  const f = fullScenario();
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await f.s.call(name, args, signal);
    if (name !== "whoami") return result;
    const caller = result as { grants: object };
    return kind === "service" ? { ...caller, kind } : { ...caller, grants: { ...caller.grants, [kind]: ["extra"] } };
  };
  const report = await acceptDev({ ...f.options, connect: async () => ({ ...f.gateway, call }) });
  expect(f.s.calls).toEqual(["whoami"]);
  expect(report.steps.whoami.status).toBe("unverified");
});

it("rechecks a paid run's owner grants before the first turn and still cleans up after a downgrade", async () => {
  const f = fullScenario();
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await f.s.call(name, args, signal);
    if (name === "whoami" && f.desktop.measureP0.mock.calls.length) return { ...result, grants: { dev: ["zeros_dev_down"] } };
    return result;
  };
  await acceptDev({ ...f.options, connect: async () => ({ ...f.gateway, call }) });
  expect(f.desktop.stream).not.toHaveBeenCalled();
  expect(f.s.calls).toContain("zeros_dev_down");
});

it("does not provision a paid preview if its creator cannot register the approved providers", async () => {
  const f = fullScenario();
  const gateway = await f.options.connect();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await f.s.call(name, args);
    if (name !== "whoami") return result;
    return { ...result, grants: { dev: ["zeros_dev_up", "zeros_dev_status", "zeros_dev_down",
      "workos_dev_sign_in_credential", "zeros_dev_grant", "zeros_dev_github_assign"] } };
  };
  const report = await acceptDev({ ...f.options, connect: async () => ({ ...gateway, call }) });
  expect(f.s.calls).toEqual(["whoami"]);
  expect(report.steps.whoami.status).toBe("unverified");
});

it("refuses a connection with access outside Dev before admitting a preview", async () => {
  const s = scenario();
  const broad = vi.fn(async (name: string, args: Record<string, string>) =>
    ({ ...await s.call(name, args), environments: ["dev", "alpha"] }));
  const report = await acceptDev({ ...s.options, connect: async () => ({ call: broad, close: async () => {} }) });
  expect(s.calls).toEqual(["whoami"]);
  expect(report.steps.whoami.status).toBe("unverified");
});

it("withholds provider errors and still sends down after an interrupted native check", async () => {
  const s = scenario();
  const abort = new AbortController();
  s.home.mockImplementationOnce(async () => {
    abort.abort();
    throw new Error("private-provider-error");
  });
  const report = await acceptDev({ ...s.options, signal: abort.signal });
  expect(s.calls.slice(-2)).toEqual(["zeros_dev_down", "zeros_dev_status"]);
  expect(s.stop).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "failed", steps: { home: { status: "failed" }, down: { status: "passed" } } });
  expect(JSON.stringify(report)).not.toContain("private-provider-error");
});

it.each(["accepted", "declined", "cleanup missing", "cost missing"])("grants only after sign-in and leaves tester cleanup to the preview sweep when %s", async scenario => {
  const consent = scenario !== "declined";
  const f = fullScenario();
  const order: string[] = [];
  const tester = "zeros-dev-tester-2";
  if (scenario !== "cleanup missing") f.s.providerSweep.mockResolvedValue(verifiedSweep);
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    if (name === "zeros_dev_grant") {
      order.push("grant");
      return { state: "applied", preview_id: args.preview_id, operation_id: args.operation_id, grant: args.grant, fixture: args.fixture };
    }
    if (name === "zeros_dev_github_assign") {
      order.push(args.release ? "release" : "assign");
      if (args.release) throw new Unverified();
      return { state: "assigned", preview_id: args.preview_id, fixture: args.fixture, lease_generation: args.lease_generation,
        tester: { login: tester, id: 53 }, released_at: null };
    }
    if (name === "zeros_dev_down") order.push("down");
    return f.s.call(name, args, signal);
  };
  const confirm = vi.fn(async () => { order.push("confirmation"); return consent; });
  const desktop = { ...f.desktop,
    organization: async () => ({ id: "11111111-1234-4123-8123-111111111111", name: "private-organization" }),
    proGrant: async () => { order.push("pro"); },
    connectTester: async () => { order.push("github"); return true; },
    registrationReady: async () => true,
    providerReadiness: async () => { order.push("models"); return true; },
    createFixture: async () => {
      order.push("create");
      return { ...f.fixture, repository: tester + "/zd-fixture-1" };
    },
    cost: async () => scenario === "cost missing" ? null : ({ totalUsd: 0.02, estimated: true, extra: "private-field" }),
    close: async () => { order.push("stop"); },
  };
  const report = await acceptDev({ ...f.options,
    connect: async () => ({ ...fixtureGateway(call, confirm), call, close: async () => {} }),
    launch: async () => { order.push("sign-in"); return desktop; } });
  expect(order).toEqual(["sign-in", "grant", "pro", "assign", "github", "confirmation",
    ...(consent ? ["models", "create"] : []), "stop", "down"]);
  expect(report.status).toBe(scenario === "accepted" ? "passed" : "unverified");
  if (scenario === "cleanup missing") expect(report.steps.sweep.status).toBe("unverified");
  if (scenario === "cost missing") expect(report.steps.agent_cost.status).toBe("unverified");
  else if (consent) expect(report.receipts.agentCost).toEqual({ totalUsd: 0.02, estimated: true });
  else expect(f.desktop.stream).not.toHaveBeenCalled();
  expect(JSON.stringify(report)).not.toMatch(/private-|zd-test-|synthetic-fixture|zd-fixture-1/);
});

it("does not resume paid actions when an old lease reappears after replacement", async () => {
  const f = fullScenario();
  let swapped = false;
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await f.s.call(name, args, signal);
    if (!swapped && name === "zeros_dev_status" && f.desktop.measureP0.mock.calls.length) {
      swapped = true;
      return { ...result, lease_generation: preview.lease_generation.slice(0, -1) + "2" };
    }
    return result;
  };
  await acceptDev({ ...f.options, connect: async () => ({ ...f.gateway, call }) });
  expect(swapped).toBe(true);
  expect(f.desktop.stream).not.toHaveBeenCalled();
  expect(f.phases).not.toContain("editFile");
  expect(f.s.calls).not.toContain("zeros_dev_down");
});

it("does not request credentials if prompt delivery was not confirmed", async () => {
  const f = fullScenario();
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await f.s.call(name, args, signal);
    return name === "zeros_dev_status" ? { ...result, prompt_delivery: false } : result;
  };
  const report = await acceptDev({ ...f.options, connect: async () => ({ ...f.gateway, call }) });
  expect(report.steps.ready.status).toBe("unverified");
  expect(f.s.calls).not.toContain("workos_dev_sign_in_credential");
  expect(f.s.calls).toContain("zeros_dev_down");
});

it("retires the run if the clean main revision changes during fixture setup, preserving teardown", async () => {
  const f = fullScenario();
  const report = await acceptDev({ ...f.options, main: () => f.gateway.seedSharedWorkspace.mock.calls.length
    ? "b".repeat(40) : revision.commit });
  expect(f.desktop.sharedWorkspace).not.toHaveBeenCalled();
  expect(f.desktop.stream).not.toHaveBeenCalled();
  expect(report.steps.shared_workspace.status).toBe("unverified");
  expect(report.steps.down.status).toBe("passed");
});

it.each(["revision and generation", "generation only"])("never targets a replaced ordinary preview during cleanup after changing %s", async change => {
  const s = scenario();
  let reads = 0;
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    const result = await s.call(name, args, signal);
    if (name !== "zeros_dev_status" || args.sweep || (++reads === 1 && change === "generation only")) return result;
    return { ...result, ...(change === "generation only" ? {} : { commit_sha: "e".repeat(40) }),
      lease_generation: preview.lease_generation.slice(0, -1) + "2" };
  };
  const report = await acceptDev({ ...s.options, connect: async () => ({ call, close: async () => {} }) });
  expect(s.calls).not.toContain("zeros_dev_down");
  expect(report.steps.down.status).not.toBe("passed");
});

it("binds the live run signal to preview admission but keeps its receipt for independent cleanup", async () => {
  const s = scenario();
  const stop = new AbortController();
  let admitted: AbortSignal | undefined;
  const call = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
    if (name === "zeros_dev_up") {
      admitted = signal;
      stop.abort();
    }
    return s.call(name, args, signal);
  };
  await acceptDev({ ...s.options, signal: stop.signal, connect: async () => ({ call, close: async () => {} }) });
  expect(admitted).toBe(stop.signal);
  expect(s.calls.slice(-3)).toEqual(["zeros_dev_status", "zeros_dev_down", "zeros_dev_status"]);
});
