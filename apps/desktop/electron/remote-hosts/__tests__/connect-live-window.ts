// The app's half of the rehearsal of `zeros connect`, by clicks: its real
// dialogs in a browser (harness-connect-live.tsx), and what the app's main
// process does for them, over the rehearsal's own Zeros.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { chromium, type Page } from "@playwright/test";
import { onTestFinished } from "vitest";
import type { LocalCommandDevice } from "@zeros/protocol/local-commands";
import { LOCAL_COMMAND_APPROVALS_EVENT, LOCAL_COMMAND_ELSEWHERE_EVENT, type LocalCommandDecision } from "../../../shared/local-commands";
import { sealedApproverKeys } from "../../local-commands/approver-key";
import { DeviceControl, parseEventStream } from "../../local-commands/control";
import { AppDeviceApprovals } from "../../local-commands/device-approvals";
import { AppDevicePairing, pairingAnswer } from "../../local-commands/device-pairing";
import { MachineCommandApprovals } from "../../local-commands/machine-approvals";

const ZEROS = "https://api.example.test";
type Args = { workspaceId: string; chatId: string; pairingId: string; comparisonCode: string; requestId: string; decision: LocalCommandDecision };

async function freePort() {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

export async function rehearsalWindow(input: {
  person: { user: string; session: string; organization: string; workspace: string; title: string; other?: string; files?: true };
  device: LocalCommandDevice;
  /** Zeros, for this signed-in person. */
  zeros(path: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }): Promise<Response>;
  /** The chat's agent: its row's ending, if that has words, and what it says last. */
  agent(prompt: string): Promise<{ row?: string; said: string }>;
  stopAgent?(): void;
  /** More of what the page may ask for. */
  native?: Record<string, (args: never) => unknown>;
  folder: string;
}): Promise<Page> {
  const { person, device } = input, over = new AbortController();
  onTestFinished(() => over.abort());

  const control = new DeviceControl({ baseUrl: () => ZEROS, token: async () => "rehearsal", fetch: (async (url: string, init: RequestInit) =>
    input.zeros(url.slice(ZEROS.length), { method: init.method!, headers: init.headers as Record<string, string>, ...(init.body ? { body: init.body as string } : {}), ...(init.signal ? { signal: init.signal } : {}) })) as typeof fetch });
  const signing = { control, session: () => ({ accountId: person.user, sessionId: person.session }), device: () => device,
    keys: () => keys };
  const keys = sealedApproverKeys(input.folder, { available: async () => true, seal: async text => Buffer.from(text), unseal: async sealed => ({ plainText: sealed.toString(), shouldReEncrypt: false }) });
  const pairing = new AppDevicePairing(signing);
  let page!: Page;
  const emit = (event: string, payload: unknown) => void page.evaluate(([name, value]) => (globalThis as unknown as { rehearsalEmit(name: string, value: unknown): void }).rehearsalEmit(name as string, value), [event, payload] as const).catch(() => {});
  const machines: MachineCommandApprovals = new MachineCommandApprovals({ approvals: new AppDeviceApprovals(signing),
    changed: () => { emit(LOCAL_COMMAND_APPROVALS_EVENT, machines.views()); emit(LOCAL_COMMAND_ELSEWHERE_EVENT, machines.elsewhere()); } });
  const native: Record<string, (args: Args) => unknown> = {
    local_commands_approvals: () => machines.views(),
    local_commands_elsewhere: () => machines.elsewhere(),
    local_commands_decide: ({ requestId, decision }) => machines.decide(requestId, decision).then(() => true),
    local_commands_device: () => ({ deviceId: device.deviceId, headers: { "x-zeros-device-id": device.deviceId, "x-zeros-device-registration": device.registrationId, "x-zeros-device-instance": device.instanceId } }),
    device_pairing_issue: ({ workspaceId, chatId }) => pairingAnswer(pairing.issue(workspaceId, chatId)),
    device_pairing_read: ({ workspaceId, pairingId }) => pairingAnswer(pairing.read(workspaceId, pairingId)),
    device_pairing_confirm: ({ workspaceId, pairingId, comparisonCode }) => pairingAnswer(pairing.confirm(workspaceId, pairingId, comparisonCode)),
    device_pairing_cancel: ({ workspaceId, pairingId }) => pairing.cancel(workspaceId, pairingId).then(() => true),
  };

  const port = await freePort(), at = `http://127.0.0.1:${port}/apps/desktop/src/renderer/harnesses/harness-connect-live.html`;
  const vite = spawn("pnpm", ["exec", "vite", "--mode", "ui-smoke", "--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    { detached: true, stdio: "ignore", env: { ...process.env, NODE_ENV: "development", VITEST: undefined, VITE_CONTROL_PLANE_URL: ZEROS } });
  onTestFinished(() => { try { process.kill(-vite.pid!, "SIGTERM"); } catch { /* It ended already. */ } });
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on("pageerror", error => console.error(`[connect-live window] ${error.message}`));
  await page.addInitScript(value => { (globalThis as unknown as { rehearsal: unknown }).rehearsal = value; }, person);
  await page.exposeFunction("rehearsalNative", async (command: string, args: Args) => await (native[command] ?? input.native?.[command] as typeof native[string] | undefined)?.(args) ?? null);
  await page.exposeFunction("rehearsalAsk", input.agent);
  await page.exposeFunction("rehearsalStop", () => input.stopAgent?.());
  await page.route(`${ZEROS}/**`, async route => {
    const request = route.request(), open = { "access-control-allow-origin": "*", "access-control-allow-headers": "*, authorization", "access-control-allow-methods": "*" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: open });
    const body = request.postData(), reply = await input.zeros(request.url().slice(ZEROS.length), { method: request.method(), headers: await request.allHeaders(), ...(body ? { body } : {}) });
    await route.fulfill({ status: reply.status, headers: { ...open, "content-type": reply.headers.get("content-type") ?? "application/json" }, body: await reply.text() });
  });
  const until = Date.now() + 60_000;
  while (!await fetch(at).then(reply => reply.ok, () => false)) {
    if (Date.now() > until) throw new Error("The window's page never answered");
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  await page.goto(at);
  await page.locator("[data-app-rail]").waitFor({ timeout: 60_000 });
  // As the app's channel does: whatever changes is read again.
  void (async () => {
    while (!over.signal.aborted) try {
      for await (const { event } of parseEventStream(await control.events(device, over.signal))) if (event === "approvals") void machines.refresh();
    } catch { await new Promise(resolve => setTimeout(resolve, 500)); }
  })();
  return page;
}
