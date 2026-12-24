import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { AgentHandoverControl } from "../agent-handover-control";
import { CloudHandovers } from "../cloud-handovers";
import type { RemoteHostController } from "../controller";
import { machineRequest } from "../device-registration";
import { RemoteHostsEntitlements } from "../entitlement";
import { RemoteHostsService } from "../service";
import { fakeOverdue, fakePairedHost, fakeReconnects } from "./fake-host";

const OWNER = { contents: 1, document: 0, appWindow: true }, identity = { account: randomUUID(), session: "session-1" };
/** The app's start as main has it: the role is read once, then a window turns other places on. `unread`: that reading failed. */
async function start(role: string | null | "unread", computers: "none" | "this" = "none") {
  const fetch = vi.fn(async () => Response.json({ organizations: [{ id: randomUUID(), name: "Acme", personal: false, agents: ["claude"], projects: [{ projectId: "acme/web", name: "web" }] }] })), told: boolean[] = [];
  const entitlements = new RemoteHostsEntitlements({ api: () => "https://api.example.test", lookup: async () => { if (role === "unread") throw new Error("offline"); return { accountId: identity.account, staffRole: role }; } });
  const control: AgentHandoverControl = new AgentHandoverControl({
    hosts: { list: () => service.handoverHosts().list() } as never, cloud: new CloudHandovers(machineRequest({ token: async () => "token", base: () => "https://api.example.test", fetch })),
    entitled: () => entitlements.entitled(identity), any: any => { told.push(any); }, person: () => ({ accountId: identity.account, name: null }), computerId: () => randomUUID(), write: () => true });
  const paired = computers === "this" ? [{ ...fakePairedHost(randomUUID(), {}), carrier: "local" }] : [];
  const controller = { attachesLocal: true, paired: () => paired, noAccess: fakeReconnects(), addedAgain: fakeReconnects(), takenOff: fakeReconnects(), reconnects: fakeReconnects(), overdue: fakeOverdue(), shutdown: () => {},
    status: () => ({ connected: false }), repositoryLabels: () => ({}), connect: async () => { throw new Error("not in this test"); } } as unknown as RemoteHostController;
  const service: RemoteHostsService = new RemoteHostsService({ controller: () => controller, authorizer: entitlements, identity: () => identity, emit: () => {}, hostsChanged: any => { void control.reaches(any); } });
  await entitlements.ensure(identity);
  const { reason } = service.setEnabled(OWNER, true);
  await new Promise(resolve => setTimeout(resolve, 50));
  return { fetch, told, reason, control };
}

describe("an app that starts", () => {
  it.each([[null, "none"], ["support", "none"], ["unread", "none"], ["unread", "this"]] as const)("asks Zeros nothing about Cloud with the role %s and %s of its computers there", async (role, computers) => {
    const { fetch, control, reason } = await start(role, computers);
    expect(reason).toBe(role === "unread" ? "entitlement-unknown" : "not-entitled");
    await control.receive({ type: "handover.request", requestId: randomUUID(), action: "computers" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks once with the role, and then agents hear of Cloud", async () => {
    const { fetch, told } = await start("developer");
    expect(fetch.mock.calls.map(([url]: unknown[]) => url)).toEqual(["https://api.example.test/v1/cloud-v2/agent-handovers/places"]);
    expect(told.at(-1)).toBe(true);
  });
});
