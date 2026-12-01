import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { systemEnvironment } from "../dev-environment/state.mjs";
import { run } from "../dev-environment/processes.mjs";
import { startEgressGuard } from "../native-alpha/egress.mjs";
import { completeHostedSignIn } from "../native-alpha/signin.mjs";
import { previewInstanceSlugs } from "../dev-preview-profile.mjs";
import { Unverified } from "./run.mjs";

function nativeRequest(socketPath, action, value) {
  return new Promise(resolve => {
    const socket = connect(socketPath);
    let result = "";
    socket.setTimeout(5000, () => socket.destroy());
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

export async function launchDesktops(target, fixture, signal) {
  const directory = await mkdtemp("/tmp/zeros-dev-acceptance-");
  const controller = new AbortController();
  const shutdown = new Error("acceptance_desktops_stop");
  const runSignal = AbortSignal.any([signal, controller.signal]);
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
  async function poll(probe, maxMs, missing = () => new Unverified()) {
    const until = Date.now() + maxMs;
    do {
      runSignal.throwIfAborted();
      if (exited) throw new Error("native_launcher_exited");
      const result = await probe();
      if (result) return result;
      await delay(300, undefined, { signal: runSignal });
    } while (Date.now() < until);
    throw missing();
  }
  async function chat(title, organization) {
    const open = async app => {
      if (organization) await poll(() => app("select-organization", organization), 20_000);
      await poll(() => app("click", "Home"), 20_000);
      return poll(() => app("open-workspace", title), 20_000);
    };
    const workspace = await open(apps[0]);
    if (await open(apps[1]) !== workspace) throw new Error("native_workspace_mismatch");
    const previous = await poll(() => apps[0]("active-chat"), 20_000);
    await poll(() => apps[0]("new-chat"), 20_000);
    const chatId = await poll(async () => {
      const active = await apps[0]("active-chat");
      return active !== previous && active;
    }, 20_000);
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
    if (await open(apps[1]) !== workspace) throw new Error("native_reconnect_workspace_mismatch");
    await poll(() => apps[1]("open-chat", chatId), 45_000, () => new Error("native_reconnect_missing_chat"));
    await poll(() => apps[1]("reply", { chatId, marker: last }), 45_000, () => new Error("native_reconnect_missing_history"));
    await turn(apps[0], apps[1]);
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
    for (const app of apps) {
      await poll(() => app("click", "Sign in"), 30_000);
      const authorizeUrl = await poll(() => app("authorize"), 30_000);
      const result = await completeHostedSignIn({ ...fixture, authorizeUrl, proxyUrl: proxy.url });
      if (signal.aborted || !await app("callback", result.link)) throw new Error("native_sign_in_callback_failed");
      await poll(() => app("present", "Home"), 90_000);
    }
    return { home: () => chat("Home"), cloud: chat, close };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  } finally {
    await proxy?.close();
  }
}
