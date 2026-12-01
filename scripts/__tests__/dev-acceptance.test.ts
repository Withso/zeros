import { spawnSync } from "node:child_process";
import { constants, createPublicKey, publicEncrypt, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { acceptDev, Unverified } from "../dev-acceptance/run.mjs";
import { joinWithInvite } from "../dev-acceptance/native.mjs";
import { confirmReadCycle, requestChatWrites } from "../dev-acceptance/renderer-p0.cjs";
import { observeTurn } from "../dev-acceptance/renderer-runtime.cjs";

const revision = { branch: "zeros/ab12cd34", commit: "a".repeat(40) };
const id = "te123st4";
const slot = "zd-1", lease = "0123456789ab";
const preview = { id, branch: revision.branch, commit_sha: revision.commit, mode: "standard",
  provisioning_configured: true, railway_slot: slot, lease_generation: "01234567-89ab-4000-8000-000000000000",
  url: `https://dev-api.zeros.build/p/${slot}/${lease}/` };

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

function scenario() {
  const calls: string[] = [];
  const fixture = { email: "zd-test-1@zeros.build", password: "only-a-synthetic-fixture" };
  const health = vi.fn(async () => ({ ok: true, development: { kind: "preview", id, slot, lease, commit: revision.commit } }));
  const home = vi.fn(async () => {}), cloud = vi.fn(async () => {}), stop = vi.fn(async () => {}), close = vi.fn(async () => {});
  const launch = vi.fn(async (_target: unknown, pair: unknown) => {
    expect(pair).toEqual(fixture);
    return { home, cloud, close: stop };
  });
  const call = vi.fn(async (name: string, args: Record<string, string>, _signal?: AbortSignal) => {
    calls.push(name);
    if (name !== "whoami") expect(args.environment).toBe("dev");
    switch (name) {
      case "whoami":
        return { principal: "private-caller", environments: ["dev"], grants: { dev: [
          "zeros_dev_up", "zeros_dev_status", "zeros_dev_down", "workos_dev_sign_in_credential",
        ] } };
      case "zeros_dev_up":
        expect(args).toMatchObject(revision);
        return preview;
      case "zeros_dev_status":
        expect(args.id).toBe(id);
        return { ...preview, status: "ready" };
      case "workos_dev_sign_in_credential": {
        expect(args.preview_id).toBe(id);
        const key = createPublicKey({ key: Buffer.from(args.public_key!, "base64url"), format: "der", type: "spki" });
        const encrypted_password = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
          Buffer.from(fixture.password)).toString("base64url");
        return { preview_id: id, email: args.fixture === "b" ? "zd-test-2@zeros.build" : fixture.email, encrypted_password };
      }
      case "zeros_dev_down":
        expect(args.id).toBe(id);
        expect(_signal).toBeUndefined();
        return { ...preview, status: "deleted", receipt: [{ state: "deleted", name: "private-resource" }] };
      default: throw new Error("Unexpected call");
    }
  });
  const connect = async () => ({ call, close });
  return { fixture, calls, call, launch, health, home, cloud, stop, options: { revision, connect, launch, health } };
}

it("verifies the exact preview, decrypts its synthetic fixture, and reports redacted teardown evidence", async () => {
  const s = scenario();
  const report = await acceptDev({ ...s.options, cloudWorkspace: "Cloud fixture", cloudOrganization: "Fixture organization" });
  expect(s.calls).toEqual(["whoami", "zeros_dev_up", "zeros_dev_status", "workos_dev_sign_in_credential", "zeros_dev_down"]);
  expect(s.home).toHaveBeenCalledOnce();
  expect(s.cloud).toHaveBeenCalledWith("Cloud fixture", "Fixture organization");
  expect(s.stop).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "unverified", steps: { home: { status: "passed" }, cloud: { status: "passed" } },
    receipts: { down: { preview_id: id, status: "deleted", deleted: 1 }, sweep: { status: "unverified" } } });
  expect(JSON.stringify(report)).not.toMatch(/private-|synthetic-fixture|zd-test-|internal\.zeros|89ab/);
});

function fullScenario() {
  const s = scenario();
  const phases: string[] = [];
  const fixture = { workspaceId: "00000000-0000-4000-8000-000000000001", repository: "DevFixtures/zd-fixture-1",
    branch: `zd-${id}-acceptance`, baseBranch: "main",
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
    seedSharedWorkspace: vi.fn(async () => fixture),
  };
  const options = { ...s.options, full: true, cloudWorkspace: "private-workspace-title",
    connect: async () => gateway,
    launch: vi.fn(async (_target, credentials) => {
      expect(credentials.map((user: { email: string }) => user.email)).toEqual(["zd-test-1@zeros.build", "zd-test-2@zeros.build"]);
      return desktop;
    }) };
  return { s, phases, desktop, options, gateway, fixture };
}

it("runs two actors independently of Home and closes the fixture PR before shutdown", async () => {
  const s = fullScenario();
  const report = await acceptDev(s.options);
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
  expect(s.calls).toEqual(["whoami", "zeros_dev_up", "zeros_dev_status", "zeros_dev_down"]);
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
  expect(s.calls.at(-1)).toBe("zeros_dev_down");
  expect(s.stop).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "failed", steps: { home: { status: "failed" }, down: { status: "passed" } } });
  expect(JSON.stringify(report)).not.toContain("private-provider-error");
});
