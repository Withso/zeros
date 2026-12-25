import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

const admin = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../admin-channel", async original => ({ ...await original<typeof import("../admin-channel")>(), callHostAdmin: admin.call }));
vi.mock("@zeros/protocol/relay/pairing", async original => ({ ...await original<typeof import("@zeros/protocol/relay/pairing")>(), RelayInvitationSchema: { parse: (value: unknown) => value } }));
import { RemoteCapabilitySchema } from "@zeros/protocol/remote-host";
import { inviteMachine } from "../machine-invite";

/** An organization's computer whose administrator approved a device. `offers`: what each look at its list says of the full terminal. */
function computer(offers: (look: number) => boolean | undefined | Error, called: string | null = "org-host", kind: string | null = "organization") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-invite-"))), said: string[] = [], asked: string[] = [], allowed: string[] = [], line: { name?: string } = {};
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const profileId = randomUUID(), hostId = randomUUID(), bootId = randomUUID(), invitationId = randomUUID(), pairingId = randomUUID(), controllerId = randomUUID(), machineId = randomUUID();
  let looks = 0;
  admin.call.mockImplementation(async (_root: string, { op, ...rest }: { op: string; controllerId?: string }) => {
    if (op === "status") return { ok: true, status: { profileId, hostId, bootId, services: { relay: true } } };
    if (op === "enrollment.show") return { ok: true, enrollment: kind && { machineId, kind, directoryExpired: false } };
    if (op === "relay.invite") return { ok: true, invitation: { mode: "pair", profileId, hostId, invitationId } };
    if (op === "relay.review") return { ok: true, offer: { invitationId, pairingId, state: "connected", confirmed: true, name: "Priya's Mac" } };
    if (op === "relay.approve") return { ok: true, paired: { controllerId } };
    if (op === "grants.full-terminal") { allowed.push(rest.controllerId!); return { ok: true }; }
    if (op !== "grants.list") throw new Error(op);
    const offer = offers(++looks);
    if (offer instanceof Error) throw offer;
    return { ok: true, grants: [{ controllerId, repositories: {}, ...(offer !== undefined && { offersFullTerminal: offer }) }] };
  });
  return { said, asked, allowed, controllerId, looks: () => looks, line, run: (answers: string[]) =>
    inviteMachine(["--profile", root], { out: text => { line.name = (JSON.parse(text) as { name: string }).name; }, called: async id => id === machineId ? called ?? undefined : undefined, err: line => said.push(line), prompt: async question => { asked.push(question); return answers.shift() ?? ""; } }) };
}

it("asks for the full terminal once the list names the device, and only somebody whose level has one", async () => {
  const yes = computer(look => look < 3 ? undefined : true);
  expect(await yes.run(["ABC123", "yes"])).toBe(0);
  expect(yes.allowed).toEqual([yes.controllerId]);
  expect(yes.said.at(-1)).toBe("Allowed a full terminal.");
  const no = computer(() => false);
  expect(await no.run(["ABC123"])).toBe(0);
  expect([no.asked.length, no.allowed]).toEqual([1, []]);
  expect(no.said.at(-1)).toBe("Device approved.");
});

it("offers the name that the computer has in Zeros, and else the system's", async () => {
  for (const [called, kind, name] of [["org-host", "organization", "org-host"], [null, "organization", hostname()], ["org-host", null, hostname()]] as const) {
    const world = computer(() => false, called, kind);
    await world.run([]);
    expect(world.line.name).toBe(name.slice(0, 64));
  }
});

it.each(["Ctrl+C", "a computer that no longer answers"])("never says that an approved device was not added: %s", async how => {
  const world = computer(look => how === "Ctrl+C" || look < 2 ? undefined : new Error("ended"));
  const running = world.run(["ABC123"]);
  await vi.waitFor(() => expect(world.looks()).toBeGreaterThan(0), { timeout: 5_000 });
  if (how === "Ctrl+C") process.emit("SIGINT");
  expect(await running).toBe(0);
  expect(world.said.at(-1)).toBe("Device approved.");
});

it("gives one's own device everything here, now and later, and still asks for the code and the full terminal", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-invite-"))), asked: string[] = [], said: string[] = [], sent: Record<string, unknown>[] = [];
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const profileId = randomUUID(), hostId = randomUUID(), bootId = randomUUID(), invitationId = randomUUID(), pairingId = randomUUID(), controllerId = randomUUID(), machineId = randomUUID();
  let later = true, looks = 0;
  admin.call.mockImplementation(async (_root: string, request: { op: string; choice?: unknown }) => {
    const { op } = request;
    if (op === "status") return { ok: true, status: { profileId, hostId, bootId, services: { relay: true } } };
    if (op === "enrollment.show") return { ok: true, enrollment: { machineId, kind: "personal" } };
    if (op === "relay.invite") return { ok: true, invitation: { mode: "pair", profileId, hostId, invitationId } };
    if (op === "relay.review") return { ok: true, offer: { invitationId, pairingId, state: "connected", confirmed: true, name: "My Mac" } };
    if (op === "repositories.list") return { ok: true, repositories: [{ repositoryId: "web", retired: false, state: "approved" }, { repositoryId: "old", retired: true, state: "retired" }] };
    if (op === "relay.approve") { sent.push(request); return { ok: true, paired: { controllerId } }; }
    if (op !== "devices.projects") throw new Error(op);
    if (request.choice) sent.push(request);
    // Its first look comes before the list names the device.
    return later && ++looks > 1 ? { ok: true, projects: { preview: "p" } } : { ok: false, reason: "invalid-grant" };
  });
  const lines: string[] = [], run = () => inviteMachine(["--profile", root], { out: line => lines.push(line), name: "Studio", err: line => said.push(line), everything: true, prompt: async question => { asked.push(question); return asked.length % 2 ? "ABC123" : ""; } });
  expect(await run()).toBe(0);
  expect(asked).toEqual([expect.stringContaining("Type the code from the Mac"), expect.stringContaining("full terminal")]);
  const all = RemoteCapabilitySchema.options;
  expect(sent).toEqual([{ op: "relay.approve", pairingId, code: "ABC123", repositories: { web: all } }, { op: "devices.projects", controllerId, choice: { capabilities: all, preview: "p" } }]);
  expect(JSON.parse(lines[0]!)).toMatchObject({ name: "Studio" });
  expect(said).toEqual(['Pairing request from "My Mac".', "It may use every repository Zeros has on this computer, also those you add later.", "Device approved.", "Allow a full terminal?", expect.any(String), "Kept limited."]);
  // The device is connected all the same.
  later = false;
  expect(await run()).toBe(0);
  expect(said).toContain(`For repositories you add later, run zeros host devices projects ${controllerId} --all-personal --profile ${root}`);
}, 20_000);
