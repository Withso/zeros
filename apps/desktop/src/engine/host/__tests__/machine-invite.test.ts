import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

const admin = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("../admin-channel", async original => ({ ...await original<typeof import("../admin-channel")>(), callHostAdmin: admin.call }));
vi.mock("@zeros/protocol/relay/pairing", async original => ({ ...await original<typeof import("@zeros/protocol/relay/pairing")>(), RelayInvitationSchema: { parse: (value: unknown) => value } }));
import { RemoteCapabilitySchema } from "@zeros/protocol/remote-host";
import { inviteMachine, PAIRING_ENDED } from "../machine-invite";
import { writeServiceMarker } from "../service-marker";
import { SERVICE_EXIT } from "../service-exit";
import * as windowsProfile from "../windows-profile";
import { madeProfileRoot, onWindows, windowsTimeout } from "./profile-fixtures";

/** An organization's computer whose administrator approved a device. `offers`: what each look at its list says of the full terminal. */
function computer(offers: (look: number) => boolean | undefined | Error, called: string | null = "org-host", kind: string | null = "organization") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-invite-"))), said: string[] = [], asked: string[] = [], allowed: string[] = [], line: { name?: string } = {};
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
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-invite-"))), asked: string[] = [], said: string[] = [], sent: Record<string, unknown>[] = [];
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const profileId = randomUUID(), hostId = randomUUID(), bootId = randomUUID(), invitationId = randomUUID(), pairingId = randomUUID(), controllerId = randomUUID(), machineId = randomUUID();
  let later = true, looks = 0;
  admin.call.mockImplementation(async (_root: string, request: { op: string; choice?: unknown }) => {
    const { op } = request;
    if (op === "status") return { ok: true, status: { profileId, hostId, bootId, services: { relay: true } } };
    if (op === "enrollment.show") return { ok: true, enrollment: { machineId, kind: "personal" } };
    if (op === "relay.invite") return { ok: true, invitation: { mode: "pair", profileId, hostId, invitationId } };
    if (op === "relay.review") return { ok: true, offer: { invitationId, pairingId, state: "connected", confirmed: true, name: "My Mac" } };
    if (op === "relay.listen") return { ok: true, adding: { state: "listening" } };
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
  expect(said).toEqual([expect.stringMatching(/^Pairing request from "My Mac", \d\d:\d\d\.$/), "It may use every repository Zeros has on this computer, also those you add later.", "Connected.", "Allow a full terminal?", expect.any(String), "Kept limited."]);
  // The device is connected all the same.
  later = false;
  expect(await run()).toBe(0);
  expect(said).toContain(`For repositories you add later, run zeros host devices projects ${controllerId} --all-personal --profile ${root}`);
}, 20_000);

describe("beside the line, a device that asks through Zeros", () => {
  function own({ review, kind = "personal", listens = (_look: number): unknown => ({ state: "listening" }), comes = "asked", named = () => true }: { review?: (root: string, profileId: string) => void; kind?: string; listens?: (look: number) => unknown; comes?: "asked" | "line" | null; named?: () => boolean } = {}) {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-invite-")));
    const root = review ? madeProfileRoot(join(dir, "profile")) : dir;
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const profileId = randomUUID(), hostId = randomUUID(), bootId = randomUUID(), pairingId = randomUUID(), refused: string[] = [], approved: string[] = [], controllers: string[] = [], revoked: string[] = [];
    let looks = 0, reviews = 0, asked = false;
    admin.call.mockImplementation(async (_root: string, request: { op: string; invitationId?: string; pairingId?: string; controllerId?: string }) => {
      const { op } = request;
      if (op === "status") return { ok: true, status: { profileId, hostId, bootId, services: { relay: true } } };
      if (op === "enrollment.show") return { ok: true, enrollment: { machineId: "m", kind, directoryExpired: false } };
      if (op === "relay.invite") return { ok: true, invitation: { mode: "pair", profileId, hostId, invitationId: "line" } };
      if (op === "relay.listen") {
        const adding = listens(looks += 1);
        asked ||= (adding as { state?: string } | null)?.state === "asked";
        return adding ? { ok: true, adding } : { ok: false, reason: "not-available" };
      }
      if (op === "relay.review") {
        reviews += 1;
        review?.(root, profileId);
        const from = comes === "line" ? "line" : comes === "asked" && asked ? "asked" : null;
        return { ok: true, offer: from ? { invitationId: from, pairingId, state: "connected", confirmed: true, name: "My Mac" } : null };
      }
      if (op === "relay.refuse") { refused.push(request.invitationId!); return { ok: true, refused: true }; }
      if (op === "repositories.list") return { ok: true, repositories: [{ repositoryId: "web", retired: false, state: "approved" }] };
      if (op === "relay.approve") { approved.push(request.pairingId!); controllers.push(randomUUID()); return { ok: true, paired: { controllerId: controllers.at(-1) } }; }
      if (op === "grants.revoke") { revoked.push(request.controllerId!); return { ok: true }; }
      return named() ? { ok: true, projects: { preview: "p" } } : { ok: false, reason: "not-found" };
    });
    const said: string[] = [];
    const run = (everything = true) => inviteMachine(["--profile", root], { out: () => {}, err: line => { said.push(line); }, name: "Studio", ...(everything && { everything }), prompt: async question => question.startsWith("Which") ? "web" : question.startsWith("What may") ? "read" : question.startsWith("Type the code") ? "ABC123" : "" });
    return { run, said, refused, approved, controllers, revoked, pairingId, looks: () => looks, reviews: () => reviews };
  }

  describe("losing the host while waiting for a device", () => {
    it.each(["personal", "organization"])("recognizes a delayed removal of the same %s computer", async kind => {
      if (onWindows) {
        const inspect = windowsProfile.inspectWindowsFile;
        const timing = vi.spyOn(windowsProfile, "inspectWindowsFile").mockImplementation(async (...args) => {
          const start = performance.now();
          try { return await inspect(...args); }
          finally { console.log(kind, Math.round(performance.now() - start), "ms"); }
        });
        onTestFinished(() => timing.mockRestore());
      }
      const w = own({ kind, review(root, profileId) {
        const timer = setTimeout(() => writeServiceMarker(root, profileId, SERVICE_EXIT.ended), 50);
        onTestFinished(() => clearTimeout(timer));
        throw new Error("host stopped");
      } });
      expect(await w.run()).toBe(SERVICE_EXIT.ended);
      expect(w.said).toEqual(["This computer was removed from your Zeros account."]);
    });

    it.each(["missing", "older", "other profile", "other reason"])("keeps the connection error for a %s stop record", async why => {
      const w = own({ review(root, profileId) {
        if (why !== "missing") writeServiceMarker(root, why === "other profile" ? randomUUID() : profileId,
          why === "other reason" ? SERVICE_EXIT.needsSignIn : SERVICE_EXIT.ended, new Date(Date.now() + (why === "older" ? -60_000 : 1)));
        throw new Error("host stopped");
      } });
      expect(await w.run()).toBe(1);
      expect(w.said).toEqual(["Check that the Relay host is online and try again."]);
    }, windowsTimeout(60_000) ?? 8_000);

    it("cancels immediately while waiting for the supervisor", async () => {
      const existing = new Set(process.listeners("SIGINT"));
      const w = own({ review() {
        const interrupt = process.listeners("SIGINT").find(fn => !existing.has(fn))!;
        setTimeout(() => interrupt("SIGINT"), 30);
        throw new Error("host stopped");
      } });
      expect(await w.run()).toBe(1);
      expect(w.said).toEqual([PAIRING_ENDED]);
    }, windowsTimeout(60_000) ?? 2_000);
  });

  it("is approved with its code like one with the line, which then ends", async () => {
    const w = own({ listens: look => look < 2 ? { state: "listening" } : { state: "asked", invitationId: "asked", name: "My Mac" } });
    expect(await w.run()).toBe(0);
    expect([w.approved, w.refused]).toEqual([[w.pairingId], ["line"]]);
  });

  const asks = (look: number) => look < 2 ? { state: "listening" } : { state: "asked", invitationId: "asked", name: "My Mac" };

  it("says what the Mac asks about, and waits for the Yes there", async () => {
    let yes = false, later = 0, looks = 0;
    const now = performance.now.bind(performance), clock = vi.spyOn(performance, "now").mockImplementation(() => now() + later);
    onTestFinished(() => clock.mockRestore());
    const w = own({ listens: asks, named: () => { looks += 1; return yes; } }), running = w.run();
    await vi.waitFor(() => expect(w.said.at(-1)).toBe("Now press Yes on your Mac."), { timeout: 8_000 });
    expect(w.said).toContain("Connected.");
    // Nobody hurries them.
    [later, looks] = [5 * 60_000, 0];
    await vi.waitFor(() => expect(looks).toBeGreaterThan(1), { timeout: 3_000 });
    yes = true;
    expect(await running).toBe(0);
    expect(w.said.filter(line => line === "Now press Yes on your Mac.")).toHaveLength(1);
    expect(w.said.join()).not.toContain("For repositories you add later");
  }, 15_000);

  it("isn't done when the Mac never says Yes", async () => {
    const w = own({ listens: asks, named: () => false }), running = w.run();
    await vi.waitFor(() => expect(w.said.at(-1)).toBe("Now press Yes on your Mac."), { timeout: 8_000 });
    process.emit("SIGINT");
    // Setup asks for a device again the next time, and doesn't find this one.
    expect([await running, w.said.at(-1), w.revoked]).toEqual([1, "Your Mac didn't say Yes, so it isn't connected.", w.controllers]);
  }, 15_000);

  it("leaves the line as it is", async () => {
    const w = own({ comes: "line" });
    expect(await w.run()).toBe(0);
    expect([w.approved.length, w.refused]).toEqual([1, []]);
  });

  it("goes on with the line when the running service is an earlier version, which closes the connection at a question it doesn't know", async () => {
    const w = own({ comes: "line", listens: () => { throw new Error("The host closed the admin connection."); } });
    expect(await w.run()).toBe(0);
    expect([w.approved.length, w.looks()]).toEqual([1, 1]);
  });

  it("ends both when nobody comes", async () => {
    const w = own({ comes: null, listens: () => ({ state: "asked", invitationId: "asked", name: "My Mac" }) }), running = w.run();
    await vi.waitFor(() => expect(w.looks()).toBeGreaterThan(1), { timeout: 5_000 });
    process.emit("SIGINT");
    expect(await running).toBe(1);
    expect(w.refused.sort()).toEqual(["asked", "line"]);
  });

  it("isn't asked for by zeros host invite, on an organization's computer, or again on an older one", async () => {
    const plain = own({ comes: "line" });
    await plain.run(false);
    const theirs = own({ comes: "line", kind: "organization" });
    await theirs.run();
    expect([plain.looks(), theirs.looks()]).toEqual([0, 0]);
    const older = own({ comes: null, listens: () => null }), running = older.run();
    await vi.waitFor(() => expect(older.reviews()).toBeGreaterThan(2), { timeout: 5_000 });
    process.emit("SIGINT"); await running;
    expect(older.looks()).toBe(1);
  });
});
