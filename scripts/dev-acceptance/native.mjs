import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { systemEnvironment } from "../dev-environment/state.mjs";
import { run } from "../dev-environment/processes.mjs";
import { startEgressGuard } from "../native-alpha/egress.mjs";
import { completeHostedSignIn } from "../native-alpha/signin.mjs";
import { previewInstanceSlugs } from "../dev-preview-profile.mjs";
import { Unverified } from "./run.mjs";
import { p0HistoryGatherMs } from "./p0.mjs";
import { githubAuthorization } from "./external-links.cjs";
import { openTesterBrowser } from "./tester.mjs";

const longActions = new Set(["tester-start", "tester-ready", "before-registration", "provider-ready", "fixture-create", "fixture-ready",
  "account", "organization", "agent-cost", "workspace", "pro-grant", "create-organization", "invite", "file-edit", "terminal", "commit", "push", "pr-open", "pr-close"]);

function nativeRequest(socketPath, action, value) {
  return new Promise(resolve => {
    const socket = connect(socketPath);
    let result = "";
    socket.setTimeout(longActions.has(action) ? 145_000 : action === "p0-reread" ? 10_000 : 5_000, () => socket.destroy());
    socket.on("connect", () => socket.write(`${JSON.stringify({ action, value })}\n`));
    socket.on("data", buffer => {
      result += buffer.toString("utf8");
      if (result.length > 16_384) socket.destroy();
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => {
      try { resolve(JSON.parse(result)); } catch { resolve(null); }
    });
  });
}

export async function joinWithInvite(member, token, poll) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{20,200}$/.test(token)) throw new Unverified();
  if (!await member("open-invite-dialog")) throw new Unverified();
  await poll(() => member("fill", { field: "invite", text: token }), 20_000);
  await poll(() => member("click", "Join"), 20_000);
}

export function fixtureDesktop({ owner, email, poll, signal, openGithub = openTesterBrowser }) {
  let scope;
  return {
    async connectTester(organizationId, tester, id) {
      const identity = { email, organizationId, tester };
      if (!await owner("tester-start", identity)) throw new Unverified();
      const start = githubAuthorization(await owner("github-authorize"));
      if (!start) throw new Unverified();
      const params = new URL(start).searchParams;
      if (params.get("login") !== tester || params.get("prompt") !== "select_account" || params.size !== 7 ||
          [...params.keys()].some(key => params.getAll(key).length !== 1)) throw new Unverified();
      await openGithub(start, tester, id, signal);
      const repo = await poll(() => owner("tester-ready", identity), 30_000, undefined, 2000);
      if (!repo?.id || !repo.generation || !repo.baseBranch) throw new Unverified();
      scope = { ...identity, repositoryId: repo.id, generation: repo.generation, baseBranch: repo.baseBranch };
      return true;
    },
    async registrationReady(organizationId) {
      return scope?.organizationId === organizationId && await owner("before-registration", scope) === true;
    },
    async providerReadiness(organizationId, models) {
      if (scope?.organizationId !== organizationId) throw new Unverified();
      const selection = await owner("provider-ready", { ...scope, models });
      if (!Array.isArray(selection) || selection.length !== 3) throw new Unverified();
      scope = { ...scope, selection, models };
      return true;
    },
    async verifySelection(organizationId, provider, model) {
      if (scope?.organizationId !== organizationId || !scope.selection || scope.models[provider] !== model ||
          JSON.stringify(await owner("provider-ready", scope)) !== JSON.stringify(scope.selection)) throw new Unverified();
    },
    async createFixture(organizationId, title, tester, idempotencyKey) {
      if (scope?.organizationId !== organizationId || scope.tester !== tester || !scope.selection) throw new Unverified();
      // A missing reply can still mean a VM was created. Poll only a confirmed workspace identity.
      const created = await owner("fixture-create", { ...scope, title, idempotencyKey });
      if (!created?.workspaceId) throw new Unverified();
      const result = await poll(() => owner("fixture-ready", { ...scope, title, workspaceId: created.workspaceId }),
        300_000, undefined, 2500);
      if (result?.workspaceId !== created.workspaceId || result.baseBranch !== scope.baseBranch) throw new Unverified();
      return result;
    },
  };
}

export async function launchDesktops(target, fixture, signal) {
  const directory = await mkdtemp("/tmp/zeros-dev-acceptance-");
  const controller = new AbortController();
  const shutdown = new Error("acceptance_desktops_stop");
  const runSignal = globalThis.AbortSignal.any([signal, controller.signal]);
  let exited = false;
  const exitedPromise = run("pnpm", ["electron:dev", "--env", target.value, "--instances", "2"], {
    env: { ...systemEnvironment(), ZEROS_DEV_ACCEPTANCE_DIR: directory }, signal: runSignal, timeout: 3_600_000,
  }).then(() => { exited = true; return false; }, error => { exited = true; return error === shutdown; });
  async function close() {
    controller.abort(shutdown);
    const stopped = await exitedPromise;
    await rm(directory, { recursive: true, force: true });
    if (!stopped && !signal.aborted) throw new Error("native_shutdown_unconfirmed");
  }
  const apps = ["a", "b"].map(copy => (action, value) => nativeRequest(path.join(directory, `${copy}.sock`), action, value));
  const fixtures = Array.isArray(fixture) ? fixture : [fixture, fixture];
  async function poll(probe, maxMs, missing = () => new Unverified(), interval = 300) {
    const until = Date.now() + maxMs;
    do {
      runSignal.throwIfAborted();
      if (exited) throw new Error("native_launcher_exited");
      const result = await probe();
      if (result) return result;
      await delay(interval, undefined, { signal: runSignal });
    } while (Date.now() < until);
    throw missing();
  }
  const seed = Array.isArray(fixture) && fixtureDesktop({ owner: apps[0], email: fixtures[0].email, poll, signal: runSignal });
  async function open(app, title, organization) {
    if (organization) await poll(() => app("select-organization", organization), 20_000);
    await poll(() => app("click", "Home"), 20_000);
    return poll(() => app("open-workspace", title), 20_000);
  }
  async function createChat(sender) {
    const previous = await poll(() => sender("active-chat"), 20_000);
    await poll(() => sender("new-chat"), 20_000);
    return poll(async () => {
      const active = await sender("active-chat");
      return active !== previous && active;
    }, 20_000);
  }
  async function chat(title, organization) {
    const workspace = await open(apps[0], title, organization);
    if (await open(apps[1], title, organization) !== workspace) throw new Error("native_workspace_mismatch");
    const chatId = await createChat(apps[0]);
    const turn = async (sender, receiver) => {
      const marker = `DEV-${randomBytes(12).toString("hex")}`;
      const prompt = `Reply with exactly ${marker} and perform no actions.`;
      await poll(() => sender("send", { chatId, prompt }), 20_000);
      await poll(() => sender("reply", { chatId, marker }), 90_000);
      await poll(() => receiver("open-chat", chatId), 45_000, () => new Error("native_peer_missing_chat"));
      await poll(() => receiver("reply", { chatId, marker }), 45_000, () => new Error("native_peer_missing_reply"));
      return marker;
    };
    await turn(apps[0], apps[1]);
    const last = await turn(apps[1], apps[0]);
    if (!await apps[1]("reload")) throw new Error("native_reconnect_unavailable");
    if (await open(apps[1], title, organization) !== workspace) throw new Error("native_reconnect_workspace_mismatch");
    await poll(() => apps[1]("open-chat", chatId), 45_000, () => new Error("native_reconnect_missing_chat"));
    await poll(() => apps[1]("reply", { chatId, marker: last }), 45_000, () => new Error("native_reconnect_missing_history"));
    await turn(apps[0], apps[1]);
  }
  async function organization() {
    const [owner, member] = apps;
    const name = `ZD acceptance ${target.lease} ${randomBytes(4).toString("hex")}`;
    const ownerScope = { email: fixtures[0].email, role: "owner", name };
    const id = await owner("create-organization", ownerScope);
    if (!id) throw new Unverified();
    await poll(() => owner("organization", { ...ownerScope, id }), 30_000);
    const token = await owner("invite", { ...ownerScope, id, invitee: fixtures[1].email });
    await joinWithInvite(member, token, poll);
    await poll(() => member("organization", { email: fixtures[1].email, role: "member", name, id }), 45_000);
    for (const app of apps) await poll(() => app("select-organization", { id, name }), 20_000);
    return { id, name };
  }
  async function openShared(app, team, fixture, title, viewerRole) {
    const context = { ...fixture, organizationId: team.id, title, viewerRole };
    await poll(() => app("select-organization", team), 20_000);
    await poll(() => app("click", "Home"), 20_000);
    const key = await poll(() => app("workspace", context), 60_000, undefined, 2000);
    if (key !== "cloud://" + team.id + "/" + fixture.workspaceId ||
        await poll(() => app("open-shared", key), 20_000) !== key)
      throw new Error("native_workspace_mismatch");
    return context;
  }
  async function sharedWorkspace(team, fixture, title) {
    const context = await openShared(apps[0], team, fixture, title, "creator");
    await openShared(apps[1], team, fixture, title, "member");
    return context;
  }
  async function measureP0(workspace, budget) {
    const chatId = await createChat(apps[0]);
    await poll(() => apps[1]("open-chat", chatId), 45_000);
    const { organizationId, workspaceId } = workspace;
    const scope = { organizationId, workspaceId, chatId };
    const states = () => Promise.all(apps.map(app => app("p0-snapshot", scope)));
    const same = (a, b) => !!a && !!b && a.title === b.title && a.effort === b.effort && a.updatedAt === b.updatedAt;
    const initial = await poll(async () => {
      const [a, b] = await states();
      return same(a, b) && a;
    }, 20_000);
    const marker = randomBytes(8).toString("hex");
    const titles = ["a", "b"].map(copy => `Dev p0 ${copy} ${marker}`);
    // Put the new chat's initial history write outside the metadata sample.
    await delay(p0HistoryGatherMs, undefined, { signal: runSignal });
    const writeScope = { ...scope, controlPlaneUrl: target.controlPlaneUrl };
    try {
      await poll(async () => (await Promise.all(apps.map(app => app("p0-arm", scope)))).every(Boolean), 20_000);
      const observationId = await apps[0]("p0-write-start", writeScope);
      const start = performance.now();
      const edits = await Promise.all([
        apps[0]("p0-edit", { ...scope, title: titles[0], effort: initial.effort === "max" ? "high" : "max" }),
        apps[1]("p0-edit", { ...scope, title: titles[1] }),
      ]);
      if (!edits.every(Boolean)) throw new Unverified();
      const timeout = new Error("p0_convergence_timeout");
      const converged = await poll(async () => {
        const [a, b] = await states();
        return same(a, b) && titles.includes(a.title) && [a, b];
      }, Math.max(0, budget.convergenceMs - (performance.now() - start)), () => timeout)
        .catch(error => { if (error !== timeout) throw error; return null; });
      const convergenceMs = converged ? Math.ceil(performance.now() - start) : null;
      const reread = converged && (await Promise.all(apps.map(app => app("p0-reread", scope)))).every(value => value === true);
      await delay(p0HistoryGatherMs + budget.settlingMs, undefined, { signal: runSignal });
      const writes = observationId ? await apps[0]("p0-write-read", { ...writeScope, observationId }) : null;
      const [a, b] = await states();
      return { convergenceMs, writes, timedOut: !converged,
        pushes: { a: a?.pushes, b: b?.pushes },
        stable: converged && Number.isSafeInteger(a?.pushes) && Number.isSafeInteger(b?.pushes) &&
          converged.every(state => Number.isSafeInteger(state.pushes))
          ? same(a, converged[0]) && same(b, converged[1]) &&
            a.pushes === converged[0].pushes && b.pushes === converged[1].pushes && (reread || null)
          : null };
    } finally {
      await Promise.all(apps.map(app => app("p0-stop")));
    }
  }
  async function stream(workspace, provider, model, current) {
    const { organizationId, workspaceId } = workspace;
    const [sender, receiver] = provider === "codex" ? [apps[1], apps[0]] : apps;
    await createChat(sender);
    await poll(() => sender("model-menu"), 20_000);
    await poll(() => sender("fill", { field: "model", text: model }), 20_000);
    await poll(() => sender("pick-model", { provider, model }), 20_000);
    // Choosing a different provider can create another parent chat.
    const chatId = await poll(async () => {
      const active = await sender("active-chat");
      return active && await sender("model-selected", { chatId: active, provider, model, organizationId, workspaceId }) && active;
    }, 20_000);
    const selection = { chatId, provider, model, organizationId, workspaceId };
    await poll(() => receiver("open-chat", chatId), 45_000);
    const marker = `DEV-${randomBytes(12).toString("hex")}`;
    const prompt = `Reply with exactly ${marker} and perform no actions.`;
    try {
      await Promise.all(apps.map(app => poll(() => app("arm-turn", selection), 20_000)));
      if (!await apps[0]("workspace", workspace) || !await apps[1]("workspace", { ...workspace, viewerRole: "member" }) ||
          !await apps[1]("account", { email: fixtures[1].email })) throw new Unverified();
      await seed.verifySelection(organizationId, provider, model);
      await current();
      runSignal.throwIfAborted();
      if (!await sender("send", { ...selection, prompt })) throw new Unverified();
      const results = await Promise.all(apps.map(app => poll(() => app("turn-result"), 90_000)));
      if (results.some(result => result !== "streamed")) throw new Error("native_stream_delta_missing");
      await Promise.all(apps.map(app => poll(() => app("reply", { chatId, marker }), 45_000)));
      return { chatId, marker };
    } finally {
      await Promise.all(apps.map(app => app("disarm-turn")));
    }
  }
  async function reconnect(team, fixture, title, completed) {
    const member = apps[1];
    if (!await member("reload")) throw new Error("native_reconnect_unavailable");
    await openShared(member, team, fixture, title, "member");
    for (const turn of completed) {
      await poll(() => member("open-chat", turn.chatId), 45_000);
      await poll(() => member("reply", turn), 45_000);
    }
    if (!completed.length) throw new Unverified();
  }
  let writeFixture;
  async function fixtureAction(action) {
    const result = await apps[0](action, writeFixture);
    if (!result) throw new Unverified();
    return result;
  }
  let proxy;
  try {
    const profiles = await Promise.all(apps.map(app => poll(() => app("identity"), 360_000)));
    const slugs = previewInstanceSlugs(target, 2);
    if (profiles.some((profile, index) => profile.slug !== slugs[index] || profile.profile !== path.join(directory, slugs[index]) ||
         !profile.sessionData.startsWith(`${profile.profile}/`) || !/^\d+$/.test(profile.port) || !/^\d+$/.test(profile.engine)) ||
        profiles[0].port === profiles[1].port || Math.abs(Number(profiles[0].engine) - Number(profiles[1].engine)) < 10)
      throw new Error("native_profile_isolation_failed");
    proxy = await startEgressGuard({ allowed: ["dev-app.zeros.build", "api.workos.com", "forwarder.workos.com", ".authkit.app"] });
    // Each invocation creates and destroys its own browser and context.
    for (const [index, app] of apps.entries()) {
      await poll(() => app("click", "Sign in"), 30_000);
      const authorizeUrl = await poll(() => app("authorize"), 30_000);
      const result = await completeHostedSignIn({ ...fixtures[index], authorizeUrl, proxyUrl: proxy.url });
      if (signal.aborted || !await app("callback", result.link)) throw new Error("native_sign_in_callback_failed");
      await poll(() => app("present", "Home"), 90_000);
      if (Array.isArray(fixture)) await poll(() => app("account", { email: fixtures[index].email }), 20_000);
    }
    return {
      ...seed, home: () => chat("Home"), cloud: chat, organization, sharedWorkspace, measureP0, stream, reconnect, close,
      cost: workspace => apps[0]("agent-cost", workspace),
      proGrant: () => poll(() => apps[0]("pro-grant", { email: fixtures[0].email }), 20_000),
      async editFile(fixture) {
        writeFixture = { ...fixture.workspace, marker: randomBytes(12).toString("hex") };
        await fixtureAction("file-edit");
      },
      terminal: () => fixtureAction("terminal"),
      async commit() { writeFixture.commit = await fixtureAction("commit"); },
      push: () => fixtureAction("push"),
      openPr: () => fixtureAction("pr-open"),
      closePr: () => fixtureAction("pr-close"),
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    await proxy?.close();
  }
}
