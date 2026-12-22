import * as fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemotePrincipal } from "@zeros/protocol/remote-host";
import { OperationCatalogSchema } from "@zeros/protocol/remote-operation-catalog";
import {
  admitted, Client, FULL, operation, startHarness, startTurn, tempDir, workspaceDestination, type EventFrame, type Harness,
} from "./remote-host-fixtures";

const harnesses: Harness[] = [];
const clients: Client[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
  for (const h of harnesses.splice(0)) {
    await h.transport.stop();
    h.db.close();
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function host(options: Parameters<typeof startHarness>[1] = {}) {
  const root = tempDir();
  dirs.push(root);
  const h = await startHarness(root, options);
  harnesses.push(h);
  return h;
}

async function admit(h: Harness, controllerId: string, secret: string) {
  const session = await admitted(h, controllerId, secret);
  clients.push(session.client);
  return session;
}

const capabilities = (principal: RemotePrincipal, announce: unknown) =>
  ({ request: { principal, operation: "session.capabilities", params: { announce } } });
const AGENT = [...FULL, "read", "edit", "terminal"] as typeof FULL;
const SIGN_IN_ID = "00000000-0000-4000-8000-000000000001";
const LINK_OPERATIONS = [["AGENT_SIGN_IN_LINK", { provider: "codex" }], ["AGENT_SIGN_IN_CANCEL", { signInId: SIGN_IN_ID }]] as const;
/** A chat's mode and model. */
const CHOICE_OPERATIONS = [["AGENT_SET_MODE", { chatId: SIGN_IN_ID, modeId: "plan" }], ["AGENT_SET_MODEL", { chatId: SIGN_IN_ID, modelId: null }]] as const;

/** What a session is shown of a turn whose provider reported a tool call and then failed. */
async function failedTurn(h: Harness, client: Client, principal: RemotePrincipal) {
  const { turnId } = await startTurn(client, principal, "web");
  h.port.emit({ kind: "update", turnId, update: { sessionUpdate: "tool_call", toolCallId: "x", title: "Read", kind: "read" } });
  h.port.emit({ kind: "text", turnId, text: "Done reading." });
  h.port.emit({ kind: "done", turnId, stopReason: "failed" });
  await client.waitFor(frame => frame.type === "event" && (frame as unknown as EventFrame).event.kind === "done");
  return client.events().map(frame => frame.event).filter(event => event.turnId === turnId).map(event => ({ ...event, turnId: "t" }));
}

describe("session capabilities", () => {
  it("exposes only the public transcript binding and only on the connection that negotiated it", async () => {
    const h = await host();
    const issued = h.controllers.issue({ repositories: { web: AGENT } });
    const { client, principal } = await admit(h, issued.controllerId, issued.secret);
    expect(await client.call("read", capabilities(principal, ["transcript-binding"])))
      .toEqual({ ok: true, result: { accepted: ["transcript-binding"] } });
    expect(await client.call("resume", {})).toMatchObject({ ok: true });
    const { workspaceId, chatId } = await startTurn(client, principal, "web");
    const request = { principal, operation: "messages.window", destination: workspaceDestination(workspaceId), params: { chatId } };
    const page = await client.call("read", { request });
    expect(page.ok).toBe(true);
    expect(page.result).not.toHaveProperty("binding");
    const bound = await client.call("read", { request, includeTranscriptBinding: true });
    expect(bound.ok).toBe(true);
    expect((bound.result as { binding: unknown }).binding).toEqual({
      workspaceId, repositoryId: "web", generation: h.bindings.get(workspaceId)!.generation,
    });
    await client.close();
    const next = await admit(h, issued.controllerId, issued.secret);
    expect(await next.client.call("resume", {})).toMatchObject({ ok: true });
    expect(await next.client.call("read", { request, includeTranscriptBinding: true }))
      .toEqual({ ok: false, reason: "not-available" });
  });

  it("says what the host supports, the same to every session that negotiated it and to no other", async () => {
    const h = await host();
    const catalog = (principal: RemotePrincipal, more: object = {}) => ({ request: { principal, operation: "session.operations", params: {}, ...more } });
    const answers: unknown[] = [];
    for (const grant of [["read"], AGENT] as (typeof FULL)[]) {
      const issued = h.controllers.issue({ repositories: { web: grant } });
      const { client, principal } = await admit(h, issued.controllerId, issued.secret);
      expect(await client.call("read", capabilities(principal, ["operation-catalog", "later-thing"]))).toEqual({ ok: true, result: { accepted: ["operation-catalog"] } });
      const answer = await client.call("read", catalog(principal));
      expect(OperationCatalogSchema.parse(answer.result).operations).toContainEqual({ operation: "git.diff", revision: 2, state: "available" });
      answers.push(answer.result);
      expect(await client.call("read", catalog({ ...principal, controllerId: SIGN_IN_ID }))).toEqual({ ok: false, reason: "identity-changed" });
      for (const more of [{ destination: workspaceDestination(SIGN_IN_ID) }, { params: { all: true } }])
        expect(await client.call("read", catalog(principal, more))).toEqual({ ok: false, reason: "invalid-request" });
      await client.close();
      const earlier = await admit(h, issued.controllerId, issued.secret);
      expect(await earlier.client.call("read", catalog(earlier.principal))).toEqual({ ok: false, reason: "not-available" });
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  it("leaves a session that announces nothing as it was: no agent sessions", async () => {
    const h = await host();
    const issued = h.controllers.issue({ repositories: { web: AGENT } });
    const { client, principal } = await admit(h, issued.controllerId, issued.secret);
    expect(await client.call("resume", {})).toMatchObject({ ok: true });
    const events = await failedTurn(h, client, principal);
    expect(events.map(event => event.kind)).toEqual(["text", "done"]);
    expect(events.at(-1)).toMatchObject({ stopReason: "cancelled" });
    const destination = workspaceDestination(events[0]!.workspaceId);
    expect(await client.call("operate", operation(principal, "AGENT_SIGN_IN", destination, { provider: "codex", cols: 80, rows: 24 })))
      .toEqual({ ok: false, reason: "not-available" });
    // A host that could save a chat's mode or model still doesn't hear of them.
    const chose = vi.fn(async () => "saved" as const);
    Object.assign(h.port, { setChatMode: chose, setChatModel: chose });
    for (const [name, params] of [...LINK_OPERATIONS, ...CHOICE_OPERATIONS])
      expect(await client.call("operate", operation(principal, name, destination, params)), name).toEqual({ ok: false, reason: "not-available" });
    expect(chose).not.toHaveBeenCalled();
    expect(await client.call("read", { request: { principal, operation: "agents.signIn", destination, params: { signInId: SIGN_IN_ID } } }))
      .toEqual({ ok: false, reason: "not-available" });
  });

  it("accepts agent sessions announced before the session starts, and shows it everything from then on", async () => {
    const h = await host();
    Object.assign(h.port, { listAgents: async () => ({ checkedAt: 1, agents: [{
      provider: "codex", installed: null, runtime: null, signIn: "signed-in", allowed: true, unavailable: [], lastSignIn: { outcome: "signed-in", at: 1 },
    }] }) });
    const issued = h.controllers.issue({ repositories: { web: AGENT } });
    const { client, principal } = await admit(h, issued.controllerId, issued.secret);
    // Sent back to back: the capabilities are answered first, so the resume after it already projects for agent sessions.
    client.send({ type: "read", id: "caps", ...capabilities(principal, ["agent-sessions"]) });
    expect(await client.call("resume", {})).toMatchObject({ ok: true });
    expect((await client.waitFor(frame => frame.type === "result" && frame.id === "caps")).result)
      .toEqual({ ok: true, result: { accepted: ["agent-sessions"] } });
    // A second announcement, or one after the session started, changes nothing.
    expect(await client.call("read", capabilities(principal, ["agent-sessions"]))).toEqual({ ok: false, reason: "invalid-request" });

    const events = await failedTurn(h, client, principal);
    expect(events.map(event => event.kind)).toEqual(["update", "text", "done"]);
    expect(events.at(-1)).toMatchObject({ stopReason: "failed" });
    const sign = await client.call("operate", operation(principal, "AGENT_SIGN_IN", workspaceDestination(events[0]!.workspaceId), { provider: "codex", cols: 80, rows: 24 }));
    // It reaches the host, which runs no sign-ins here.
    expect(sign).not.toEqual({ ok: false, reason: "not-available" });
    const destination = workspaceDestination(events[0]!.workspaceId);
    for (const [name, params] of LINK_OPERATIONS)
      expect(await client.call("operate", operation(principal, name, destination, params)), name).toMatchObject({ ok: false, reason: "failed" });
    Object.assign(h.port, { signInLinkState: () => ({ state: "ended", outcome: null }) });
    expect(await client.call("read", { request: { principal, operation: "agents.signIn", destination, params: { signInId: SIGN_IN_ID } } }))
      .toEqual({ ok: true, result: { state: "ended", outcome: null } });
    expect(await client.call("read", { request: { principal, operation: "agents.list", params: {} } }))
      .toMatchObject({ ok: true, result: { agents: [{ lastSignIn: { outcome: "signed-in" } }] } });

    // A reconnect starts over with nothing accepted: nothing is kept beyond the session.
    await client.close();
    const again = await admit(h, issued.controllerId, issued.secret);
    expect(await again.client.call("resume", {})).toMatchObject({ ok: true });
    const listed = await again.client.call("read", { request: { principal: again.principal, operation: "agents.list", params: {} } });
    expect((listed.result as { agents: object[] }).agents[0]).not.toHaveProperty("lastSignIn");
  });

  it("answers only with what was both announced and implemented", async () => {
    const h = await host();
    const issued = h.controllers.issue({ repositories: { web: AGENT } });
    for (const [announce, accepted] of [
      [["later-thing", "agent-sessions"], ["agent-sessions"]],
      [["later-thing"], []],
    ] as const) {
      const { client, principal } = await admit(h, issued.controllerId, issued.secret);
      expect(await client.call("read", capabilities(principal, announce))).toEqual({ ok: true, result: { accepted } });
      await client.close();
    }
    // A host that implements nothing accepts nothing.
    const bare = await host({ sessionCapabilities: [] });
    const other = bare.controllers.issue({ repositories: { web: AGENT } });
    const { client, principal } = await admit(bare, other.controllerId, other.secret);
    expect(await client.call("read", capabilities(principal, ["agent-sessions"]))).toEqual({ ok: true, result: { accepted: [] } });
  });

  it("refuses an announcement too late, malformed or for another principal, and keeps the session", async () => {
    const h = await host();
    const issued = h.controllers.issue({ repositories: { web: AGENT } });
    const { client, principal } = await admit(h, issued.controllerId, issued.secret);
    expect(await client.call("read", capabilities({ ...principal, grantEpoch: principal.grantEpoch + 1 }, ["agent-sessions"])))
      .toEqual({ ok: false, reason: "identity-changed" });
    for (const announce of [[], ["Agent Sessions"], "agent-sessions"])
      expect(await client.call("read", capabilities(principal, announce)), JSON.stringify(announce)).toEqual({ ok: false, reason: "invalid-params" });
    expect(await client.call("read", { request: { ...capabilities(principal, ["agent-sessions"]).request, destination: workspaceDestination(principal.hostId) } }))
      .toEqual({ ok: false, reason: "invalid-request" });
    // Refusals don't use up the one announcement; starting the session does.
    expect(await client.call("snapshot", {})).toMatchObject({ ok: true });
    expect(await client.call("read", capabilities(principal, ["agent-sessions"]))).toEqual({ ok: false, reason: "invalid-request" });
    expect(client.closed).toBe(false);
  });

  it("is answered as a host from before negotiation answers it: unknown, with the session kept", async () => {
    const h = await host({ sessionCapabilities: null });
    const issued = h.controllers.issue({ repositories: { web: AGENT } });
    const { client, principal } = await admit(h, issued.controllerId, issued.secret);
    expect(await client.call("read", capabilities(principal, ["agent-sessions"]))).toEqual({ ok: false, reason: "unknown-operation" });
    expect(await client.call("resume", {})).toMatchObject({ ok: true });
    const events = await failedTurn(h, client, principal);
    expect(events.map(event => event.kind)).toEqual(["text", "done"]);
  });
});
