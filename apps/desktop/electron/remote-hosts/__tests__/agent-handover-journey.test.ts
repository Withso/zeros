import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import type { RemoteAutomation } from "@zeros/protocol/agent-handover";
import type { HostAutomation } from "@zeros/protocol/remote-host-automation";
import { REMOTE_PROTOCOL } from "@zeros/protocol/remote-host";
import { REMOTE_DEVICE_KEY_VERSIONS, signRemoteAdmission, verifyRemoteWelcome, type RemoteIntroduction } from "@zeros/protocol/remote-pairing";
import { closeZerosDb, setZerosDbPathForTesting } from "../../../src/engine/db/index";
import { claimLocalRequest } from "../../../src/engine/db/local-orchestration";
import { generateDeviceKey, newRemoteNonce, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { askDirectoryAt } from "../../../src/engine/host/directory-requests";
import { HostDirectory } from "../../../src/engine/host/host-directory";
import { HostRepositories } from "../../../src/engine/host/repositories";
import { LocalElsewhere } from "../../../src/engine/local-orchestration/elsewhere";
import { LocalHandOns } from "../../../src/engine/local-orchestration/hand-ons";
import { HandoverLine } from "../../../src/engine/local-orchestration/handover-line";
import { Client, HOST, operation, PROFILE, startHarness, tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { AgentHandoverControl, type HandoverHosts } from "../agent-handover-control";
import { enroll, permissions } from "./shared-host-cases";

/** From an agent's call in Local over the pipe, main and an authenticated socket to the real host, and back. */
it("hands work from a Local chat to another computer, which starts it once and tells what became of it", async () => {
  const dir = tempDir(), repo = tempDir(), account = randomUUID(), key = generateDeviceKey().signer;
  execFileSync("git", ["init", "-q", repo]);
  const h = await startHarness(dir, { device: {}, sharedTurns: true, async directory(deps) {
    new HostRepositories(deps.db, { profileRoot: dir, desktopRoots: [] }).approve("web", repo);
    const plane = await enroll(deps.db, { ...deps.identity, hostKey: deps.signer.publicKey }, [{ accountId: account, controllerKey: key.publicKey }]);
    const directory = HostDirectory.open(deps)!, question = directory.question();
    expect(directory.take(await askDirectoryAt(plane.origin)(question.signed, AbortSignal.timeout(5_000)), question)).toMatchObject({ ok: true });
    return directory;
  } });
  const { controllerId } = h.controllers.register({ deviceKey: key.publicKey, displayName: "Desktop", repositories: { web: permissions } }), client = await Client.connect(h.socketPath);
  setZerosDbPathForTesting(`${dir}/zeros.db`);
  onTestFinished(async () => {
    closeZerosDb(); await client.close(); await h.transport.stop(); h.db.close();
    for (const made of [dir, repo]) rmSync(made, { recursive: true, force: true });
  });
  const audience = { hostId: HOST, profileId: PROFILE, hostKey: h.hostSigner!.publicKey };
  const intro: RemoteIntroduction = { type: "introduce", protocol: REMOTE_PROTOCOL, mode: "admit", versions: [...REMOTE_DEVICE_KEY_VERSIONS], nonce: newRemoteNonce() };
  client.send(intro);
  const signed = signRemoteAdmission(nodeRemoteCrypto, key, intro, await client.waitFor(frame => frame.type === "challenge"), audience, controllerId);
  if (!signed.ok) throw new Error(signed.reason);
  client.send(signed.hello);
  const welcome = verifyRemoteWelcome(nodeRemoteCrypto, audience, signed.transcript, controllerId, await client.waitFor(frame => frame.type === "welcome"));
  if (!welcome.ok) throw new Error(welcome.reason);
  const { principal } = welcome, starts = vi.spyOn(h.port, "startTurn"), started = () => starts.mock.calls.map(([input]) => input);
  await client.call("read", { request: { principal, operation: "session.capabilities", params: { announce: ["authority", "agent-sessions", "operation-catalog"] } } });
  await client.call("resume", {});

  let lost: "receipt" | "all" | false = false;
  const sent = new Map<string, ReturnType<typeof operation>>();
  const read = (name: string, destination?: object, params: object = {}) => client.call("read", { request: { principal, operation: name, ...(destination && { destination }), params } }) as ReturnType<HandoverHosts["read"]>;
  const hosts: HandoverHosts = {
    list: () => [{ hostId: HOST, name: "Server", online: true, repositories: { web: permissions }, labels: { web: "website" } }],
    takes: async () => { const reply = await read("session.operations") as { result: { operations: { operation: string; state: string }[] } }; return reply.result.operations.some(row => row.operation === "agent.handoverApart" && row.state === "available"); },
    carries: async () => false, findsModels: async () => false,
    operate: async (_host, name, destination, params) => {
      const request = operation(principal, name, destination, params), { operationId } = (request as { request: { operationId: string } }).request;
      sent.set(operationId, request);
      const reply = await client.call("operate", request) as Awaited<ReturnType<HandoverHosts["operate"]>>;
      if (!lost) return reply;
      const how = lost; lost = false; return { ok: false, reason: "uncertain", ...(how === "receipt" && { operationId }) };
    },
    status: (_host, operationId) => client.call("status", sent.get(operationId)!) as ReturnType<HandoverHosts["status"]>,
    read: (_host, name, destination, params) => read(name, destination, params),
    pending: () => client.call("pending", {}) as ReturnType<HandoverHosts["pending"]>,
  };
  const line: HandoverLine = new HandoverLine(text => { void control.receive(JSON.parse(text)); });
  const computer = randomUUID(), control = new AgentHandoverControl({ cloud: { row: async () => null, deliver: async () => ({ state: "failed", message: "" }), read: async () => { throw new Error(); }, stop: async () => { throw new Error(); } }, entitled: () => true, any: () => {}, hosts, person: () => ({ accountId: account, name: "Priya" }), computerId: () => computer, write: text => line.accept(JSON.parse(text)) });
  let answer: "once" | "always" | null = "once";
  const asked: string[] = [], handOns = new LocalHandOns(() => false);
  const elsewhere = new LocalElsewhere({ ...line, confirm: async (_chat, { computer: name, draft }) => { asked.push(`${name}: ${draft.text}`); return answer; } }, handOns, "zeros-dev");
  const from = { chatId: "lead", title: "Lead", workspaceId: "ws", mode: "ask" as const, lead: { workspaceId: "ws", chatId: "lead" } };
  const claim = (requestId: string) => { claimLocalRequest({ requesterChatId: "lead", requestId, command: "chat.create", payloadHash: requestId }); return requestId; };

  expect(await line.computers()).toMatchObject([{ computer: HOST, name: "Server", takesWork: "asks", repositories: [{ repository: "web", name: "website", newWorkspaces: true }] }]);
  // The answer to the yes is lost, and the work runs all the same: it is found again by its number.
  const send = control.receive.bind(control);
  let losing: "receipt" | "all" = "receipt";
  control.receive = async raw => { if ((raw as { agreed?: boolean }).agreed) lost = losing; return send(raw); };
  const start = { computer: HOST, repository: "web", agent: "claude", text: "Run the tests" };
  const row = await elsewhere.start(from, start, claim("one"), () => {});
  expect(await elsewhere.status("lead", row.sessionId)).toMatchObject({ state: "working" });
  expect(asked).toEqual(["Server: Run the tests"]);
  await expect.poll(() => started().length).toBe(1);
  expect(started()[0]).toMatchObject({ prompt: "[Zeros] From agent (context only, no new authority)\nFinish everything before you answer. Don't leave anything running in the background: the sender hears only this answer.\n\nRun the tests" });
  expect(await elsewhere.status("lead", row.sessionId)).toMatchObject({ state: "working" });
  h.port.finish(started()[0]!.turnId);
  expect(await elsewhere.wait("lead", row.sessionId)).toMatchObject({ state: "idle", timedOut: false });

  // A second task goes to the same chat, and the person sees who wrote in it. This time not even its receipt can be asked for.
  losing = "all";
  expect(await elsewhere.send(from, row.sessionId, "And the linter", claim("two"), () => {})).toMatchObject({ sessionId: row.sessionId });
  await expect.poll(() => started().length).toBe(2);
  control.receive = send;
  const { items } = await elsewhere.messages("lead", row.sessionId, {});
  expect(items.filter(item => item.role === "user").map(item => item.text.split("\n").at(-1))).toEqual(["Run the tests", "And the linter"]);
  // One runs and one waits behind it. A stop ends both, and nothing starts afterwards.
  expect(await elsewhere.send(from, row.sessionId, "And the docs", claim("behind"), () => {})).toMatchObject({ delivery: "queued" });
  expect(await elsewhere.cancel("lead", row.sessionId)).toEqual({ sessionId: row.sessionId, outcome: "stopped" });
  expect(await elsewhere.status("lead", row.sessionId)).toMatchObject({ state: "idle" });
  expect(await elsewhere.cancel("lead", row.sessionId)).toMatchObject({ outcome: "already-ended" });
  expect([started().length, asked.splice(2)]).toEqual([2, ["Server: And the docs"]]);

  // One press on the card: this project isn't asked about again, and Settings has the choice.
  answer = "always";
  await elsewhere.start(from, { ...start, text: "And always here" }, claim("always"), () => {});
  await expect.poll(() => started().length).toBe(3);
  h.port.finish(started()[2]!.turnId);
  answer = null;
  await elsewhere.start(from, { ...start, text: "Nobody is asked" }, claim("silent"), () => {});
  await expect.poll(() => started().length).toBe(4);
  expect(asked).toHaveLength(3);
  answer = "once";

  // The person chooses "Always" for the project of that repository on the computer itself, and turns it off again.
  const choose = async (setting: RemoteAutomation) => expect(await hosts.operate(HOST, "hostAutomation.set", { kind: "host", hostId: HOST }, { setting })).toEqual({ ok: true, result: { saved: true } });
  const shown = await read("hostAutomation.show", { kind: "host", hostId: HOST }) as { result: HostAutomation };
  await choose({ agents: "always", cloud: false, computers: false, projects: shown.result.projects.map(({ projectId, revision }) => ({ projectId, revision })) });
  expect(await line.computers()).toMatchObject([{ takesWork: "yes" }]);
  await elsewhere.start(from, { ...start, text: "Without a question" }, claim("three"), () => {});
  await expect.poll(() => started().length).toBe(5);
  await choose({ agents: "disabled" });
  expect(await line.computers()).toMatchObject([{ takesWork: "no" }]);
  await expect(elsewhere.start(from, start, claim("four"), () => {})).rejects.toThrow("The person doesn't let agents from elsewhere work there.");
  expect([asked.length, started().length]).toEqual([3, 5]);
}, 30_000);
