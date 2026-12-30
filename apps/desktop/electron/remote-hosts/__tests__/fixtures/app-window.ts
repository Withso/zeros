// The app's real window in a browser, over main's own service in this process.
// Zeros' routes answer from the preview. The sign-in, and what macOS itself
// would draw, are imitated.
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import { createServer } from "vite";
import { onTestFinished } from "vitest";
import type { peer } from "../live-shared-peer";
import type { livePreview } from "./live-preview";
import { checkArguments } from "./main-arguments";

const src = "/apps/desktop/src/renderer";

/** The window of person `a`, whose device `main` is. `personal`: their Personal, which for a signed-in person is an organization with an id of its own. `api`: a real preview, which is asked about computers only. */
export async function appWindow({ main, preview, lease, personal, api, as = "a" }: { main: ReturnType<typeof peer>; preview: Pick<Awaited<ReturnType<typeof livePreview>>, "url" | "organization" | "people">; lease: string; personal?: string; /** Whose window it is; `b` is an ordinary member. */ as?: "a" | "b"; api?: string }) {
  const { service, caller } = main, me = preview.people[as].id, email = preview.people[as].email, called = `Person ${as.toUpperCase()}`, role = as === "a" ? "owner" : "member";
  /** What the window asked other computers to do, in order. */
  const operated: string[] = [];
  type Args = Record<string, never>;
  const commands: Record<string, (args: Args) => unknown> = {
    remote_hosts_feature: args => service.setEnabled(caller, args.enabled!),
    remote_hosts_list: () => service.hosts(caller),
    // This window runs on no Mac that others could open.
    remote_hosts_mac_access: () => null,
    remote_hosts_connect: args => service.connect(caller, args.hostId!),
    remote_hosts_disconnect: args => service.disconnect(caller, args.hostId!),
    remote_hosts_operate: args => service.operate(caller, args.hostId!, args.operation!, args.destination!, args.params, main.ask),
    remote_hosts_read: args => service.read(caller, args.hostId!, args.operation!, args.destination, args.params!),
    remote_hosts_open_workspace: args => service.openWorkspace(caller, args.hostId!, args.workspaceId!),
    remote_hosts_prompts: args => { const { action, ...chat } = args; return service.devicePrompts(caller, chat as never, action!); },
    remote_hosts_files: args => { const { action, ...place } = args; return service.deviceFiles(caller, place as never, action!); },
    remote_hosts_history: args => {
      const { do: kind, ...chat } = args as unknown as { do: string; on: boolean; hostId: string; workspaces: never; page: never; names: never };
      return kind === "keep" ? service.keepHistory(caller, chat.on) : kind === "clear" ? service.clearHistory(caller) : kind === "state" ? service.historyState(caller)
        : kind === "list" ? service.savedChats(caller) : kind === "workspaces" ? service.savedWorkspaces(caller) : kind === "names" ? service.saveWorkspaces(caller, chat.hostId, chat.workspaces) : kind === "read" ? service.savedHistory(caller, chat as never) : service.saveHistory(caller, chat as never, chat as never, chat.page, chat.names);
    },
    remote_hosts_answer: args => service.answer(caller, args.hostId!, args.answer!, args.response, main.ask),
    remote_hosts_pending: args => service.pending(caller, args.hostId!),
    remote_hosts_pair: args => service.startPairing(caller, args as never),
    remote_hosts_pair_answer: args => service.answerPairing(caller, args.pairingId!, args.go!),
    remote_hosts_pair_cancel: args => service.cancelPairing(caller, args.pairingId!),
    remote_hosts_pairings: () => service.pairingState(caller),
    remote_hosts_pair_abandon: args => service.abandonPairing(caller, args.alias!),
    remote_hosts_forget: args => service.forget(caller, args.hostId!, args.pairing),
    remote_hosts_resync: args => service.resync(caller, args.hostId!),
    remote_hosts_uncertain: args => service.uncertain(caller, args.hostId!),
    remote_hosts_uncertain_status: args => service.checkStatus(caller, args.hostId!, args.operationId!),
    app_info: () => ({ runtimeMode: "dev", channel: "dev", version: "0.1.0", platform: "darwin", arch: "arm64" }),
    auth_get_access_token: async () => ({ access_token: await main.token() }),
    auth_get_session_user: () => ({ sub: "fixture", accountId: me, sessionId: "s", email, name: called, provider: "workos" }),
  };
  // A fresh checkout has no cache folder yet.
  const caches = resolve("node_modules/.cache");
  mkdirSync(caches, { recursive: true });
  const listener = createHttpServer(), cache = mkdtempSync(join(caches, "first-day-"));
  const server = await createServer({ mode: "ui-smoke", cacheDir: cache, logLevel: "error", define: { "import.meta.env.VITE_CONTROL_PLANE_URL": JSON.stringify("https://api.example.test") },
    server: { middlewareMode: true, watch: null, hmr: { server: listener } } });
  listener.on("request", server.middlewares);
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`, browser = await chromium.launch();
  onTestFinished(async () => { await browser.close(); await server.close(); listener.close(); rmSync(cache, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(12_000);
  const html = await server.transformIndexHtml("/app.html", `<!doctype html><html><head></head><body><div id="root"></div><script type="module" src="${src}/main.tsx"></script></body></html>`);
  await page.route(`${origin}/app.html`, route => route.fulfill({ contentType: "text/html", body: html }));
  const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*" };
  await page.route("https://api.example.test/**", async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
    if (url.pathname === "/v1/me") return route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ user: { id: me, email, displayName: called, staffRole: "developer" }, capabilities: { createOrganization: false, remoteMachines: true },
      organizations: [...(personal ? [{ id: personal, slug: "personal", name: "Personal", logo: null, role: "owner", isPersonal: true, isDefault: true, defaultTeamId: null, workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } }] : []), { id: preview.organization, slug: "live", name: "Live run", logo: null, role, isPersonal: false, defaultTeamId: null, workspaceCapabilities: { local: true, cloud: true }, teamCapabilities: { multiple: false, canCreate: false } }], teams: [] }) });
    if (url.pathname.endsWith("/members")) return route.fulfill({ status: 200, headers: cors, contentType: "application/json", body: JSON.stringify({ members: (["a", "b"] as const).map(name => ({ id: preview.people[name].id, email: preview.people[name].email, display_name: `Person ${name.toUpperCase()}`, role: name === "a" ? "owner" : "member", created_at: "" })) }) });
    if (api && !url.pathname.startsWith("/v1/remote-hosts/")) return route.fulfill({ status: 404, headers: cors, contentType: "application/json", body: "{}" });
    const reply = await fetch(`${api ?? `${preview.url}/preview/p/${lease}`}${url.pathname}${url.search}`, { method: request.method(), headers: { authorization: request.headers().authorization ?? "", "content-type": "application/json" }, ...(request.postData() && { body: request.postData()! }) });
    return route.fulfill({ status: reply.status, headers: cors, contentType: "application/json", body: await reply.text() });
  });
  await page.exposeFunction("nativeInvoke", async (op: string, args: Args) => {
    if (!commands[op]) return { failed: `${op} is unavailable` };
    try {
      // As main does before anything else. A call that fails here fails for everyone in the installed app.
      if (op.startsWith("remote_hosts_")) checkArguments(op, args);
      if (op === "remote_hosts_operate") operated.push(args.operation!);
      const value = await commands[op](args) ?? null, reply = value as { ok?: boolean; reason?: string; error?: { code: string } } | null;
      if (reply?.ok === false) console.log(`[refused] ${args.operation ?? op}${args.operation === "checkout.read" ? ` ${JSON.stringify(args.params).slice(0, 120)}` : ""}: ${reply.error?.code ?? reply.reason}`);
      return { value };
    } catch (error) { return { failed: String(error) }; }
  });
  let forwarded = 0;
  const forward = setInterval(() => {
    const events = main.events.slice(forwarded);
    forwarded = main.events.length;
    if (events.length) void page.evaluate(events => (globalThis as unknown as { heard?(events: unknown[]): void }).heard?.(events), structuredClone(events) as unknown[]).catch(() => {});
  }, 50);
  onTestFinished(() => clearInterval(forward));
  await page.addInitScript(() => {
    const listeners = new Set<(event: unknown) => void>();
    Object.assign(globalThis, { heard: (events: unknown[]) => { for (const event of events) for (const listener of listeners) listener(event); }, __ZEROS_NATIVE__: {
      on: (name: string, listener: (event: unknown) => void) => { if (name === "remote-hosts") listeners.add(listener); return () => listeners.delete(listener); },
      invoke: async (op: string, args: unknown = {}) => {
        const reply = await (globalThis as unknown as { nativeInvoke(op: string, args: unknown): Promise<{ value?: unknown; failed?: string }> }).nativeInvoke(op, args);
        if (reply.failed) throw new Error(reply.failed);
        return reply.value;
      },
    } });
  });
  await page.goto(`${origin}/app.html`, { timeout: 120_000 });
  await page.getByText("Create a workspace").or(page.getByText("My workspaces")).first().waitFor({ timeout: 60_000 });
  return { page, commands, operated };
}
