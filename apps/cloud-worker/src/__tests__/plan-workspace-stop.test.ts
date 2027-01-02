import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { CloudV2PromptDelivery } from "@zeros/protocol/cloud-v2-prompts";
import type { BridgeMessage } from "@zeros/protocol/messages";
import type { SessionStore } from "../sessions/session-store";
import { CloudWorker } from "../worker";
import { FakeDriver, FakeRelay, WORKSPACE_ID, config } from "./worker-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** The control plane's side of one chat's delivery number, as prompt-outbox.integration.test.ts pins it. */
class ControlPlane {
  running = true;
  epoch = 0;
  acknowledged = 0;
  waiting: CloudV2PromptDelivery[] = [];
  outcomes: Record<string, string> = {};
  unreachable = false;
  operations: string[] = [];
  private sequence = 0;
  private wake?: () => void;

  send(extra: Partial<CloudV2PromptDelivery["payload"]>, text = "Draft a plan"): string {
    const id = randomUUID();
    this.waiting.push({ deliveryId: randomUUID(),
      payload: { chatId: "chat", userMessageId: id, agentId: "claude", mode: "prompt", startedAt: 1, prompt: [{ type: "text", text }], ...extra },
      receipt: { workspaceId: WORKSPACE_ID, chatId: "chat", userMessageId: id, epoch: String(this.epoch), sequence: String(++this.sequence),
        acceptedAt: new Date(0).toISOString(), workspaceState: "running" } });
    this.wake?.();
    return id;
  }
  /** A Stop in the chat and a Stop of the workspace each give the chat the next number. */
  stopChat(): void { this.epoch++; this.wake?.(); }
  stopWorkspace(): void { this.running = false; this.epoch++; this.waiting = []; }

  async answer(op: string, body: any, signal?: AbortSignal): Promise<unknown> {
    this.operations.push(op);
    if (op === "pull") {
      const batch = () => this.running && (this.waiting.length || this.acknowledged < this.epoch)
        ? { prompts: this.waiting.splice(0), stops: this.acknowledged < this.epoch ? [{ chatId: "chat", epoch: String(this.epoch) }] : [] } : undefined;
      const now = batch();
      if (now || !body.waitMs) return now ?? { prompts: [], stops: [] };
      await new Promise<void>((resolve, reject) => {
        this.wake = resolve;
        signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
      return batch() ?? { prompts: [], stops: [] };
    }
    if (op === "stop-ack") { this.acknowledged = Number(body.epoch); return { ok: true }; }
    if (op === "stop") {
      if (this.unreachable) return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("unreachable")), { once: true }));
      if (!body.checkOnly) this.stopChat();
      return { chatId: body.chatId, epoch: String(this.epoch), ...(body.checkOnly ? { historyChanged: true } : {}) };
    }
    if (op === "ack") return { state: "inboxed" };
    if (op === "begin") return { dispatch: true, state: "dispatching" };
    if (op === "outcome") { this.outcomes[body.userMessageId] = body.state; return { state: body.state }; }
    return { ok: true };
  }
}

async function boot(cp: ControlPlane, directory: string) {
  const relay = Object.assign(new FakeRelay(), { promptRequest: (op: string, body: unknown, signal?: AbortSignal) => cp.answer(op, body, signal) });
  const driver = new FakeDriver();
  const worker = new CloudWorker({ directory, homeDirectory: directory, transport: relay, prepareCheckout: async () => {}, drivers: { claude: () => driver } });
  cleanups.push(() => worker.dispose());
  cp.running = true;
  worker.start();
  await relay.receive({ ...config, promptOutbox: 1, agentInteractions: 1, agents: { claude: { oauthToken: "offline-review-placeholder" } } });
  return { worker, relay, driver, store: (worker as unknown as { store: SessionStore }).store };
}

/** A plan waits on screen for its review, in a turn that came through the saved queue. */
async function planned() {
  const directory = await mkdtemp(join(tmpdir(), "zeros-plan-stop-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const cp = new ControlPlane(), first = await boot(cp, directory);
  cp.send({ permissionMode: "plan" });
  await expect.poll(() => first.driver.prompts.length).toBe(1);
  void first.driver.opened!.onPermission!({ sessionId: first.driver.opened!.sessionId, nativeRequestId: "native",
    toolCall: { toolCallId: "gate", title: "ExitPlanMode", kind: "switch_mode", rawInput: { plan: "Add a login test" } },
    options: [{ optionId: "allow", name: "Approve", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] });
  await expect.poll(() => first.relay.bridge("AGENT_PERMISSION_REQUEST").length).toBe(1);
  const { permissionId } = first.relay.bridge("AGENT_PERMISSION_REQUEST")[0]!.frame as Extract<BridgeMessage, { type: "AGENT_PERMISSION_REQUEST" }>;
  const stopMachine = async () => {
    await first.relay.receive({ t: "stop", id: randomUUID() });
    expect(first.relay.frames.some(frame => frame.t === "stop-ack")).toBe(true);
    await first.worker.dispose();
  };
  return { cp, directory, permissionId, stopMachine, approve: () => cp.send({ planReview: { id: permissionId, decision: "approve" } }, "Approved the plan") };
}

it("runs a plan approved after the workspace was stopped while the plan waited", async () => {
  const f = await planned();
  f.cp.stopWorkspace();
  await f.stopMachine();
  const answer = f.approve(), next = await boot(f.cp, f.directory);
  await expect.poll(() => next.driver.prompts.length || f.cp.outcomes[answer]).toBe(1);
  expect(next.driver.prompts[0]![0]).toMatchObject({ text: expect.stringContaining("The user approved this plan. Implement it:\n\nAdd a login test") });
});

it("dismisses the plan when its chat is stopped while the machine sleeps", async () => {
  const f = await planned();
  f.cp.stopWorkspace();
  await f.stopMachine();
  f.cp.stopChat();
  const answer = f.approve(), next = await boot(f.cp, f.directory);
  await expect.poll(() => f.cp.outcomes[answer]).toBe("failed");
  expect(next.driver.prompts).toEqual([]);
  expect(next.store.hasParkedPlan("chat")).toBe(false);
});

it("dismisses the plan when its chat was stopped just before the workspace", async () => {
  const f = await planned();
  // The machine has not heard of the first Stop when the second arrives.
  f.cp.running = false;
  f.cp.stopChat();
  f.cp.stopWorkspace();
  await f.stopMachine();
  const answer = f.approve(), next = await boot(f.cp, f.directory);
  await expect.poll(() => f.cp.outcomes[answer]).toBe("failed");
  expect(next.driver.prompts).toEqual([]);
});

it("still stops in time when the control plane does not answer", async () => {
  const f = await planned();
  f.cp.stopWorkspace();
  f.cp.unreachable = true;
  const started = Date.now();
  await f.stopMachine();
  expect(Date.now() - started).toBeLessThan(6_000);
  f.cp.unreachable = false;
  const answer = f.approve(), next = await boot(f.cp, f.directory);
  await expect.poll(() => f.cp.outcomes[answer]).toBe("failed");
  expect(next.driver.prompts).toEqual([]);
}, 15_000);

it("asks the control plane nothing more when no plan was open", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-plan-stop-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  const cp = new ControlPlane(), first = await boot(cp, directory);
  cp.send({});
  await expect.poll(() => first.driver.prompts.length).toBe(1);
  cp.stopWorkspace();
  await first.relay.receive({ t: "stop", id: randomUUID() });
  expect(cp.operations).not.toContain("stop");
});
