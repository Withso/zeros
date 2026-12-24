// The app's window, driven as a person drives it: what a test of a real agent on another computer clicks and reads.
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect } from "vitest";
import { appWindow } from "./app-window";
import { MODELS, type RealAgent, type RealAgentComputer } from "./real-agent-computer";

export const command = (text: string) => `Run exactly this command in the shell, once, and nothing else: ${text}`;

/** `cost`: what this computer has spent. `left`: how much it may. `message`: counts one more, or throws. */
export async function agentWindow(computer: RealAgentComputer, { agent, planted, pictures, results, cost, left, message, say }: {
  agent: RealAgent; planted: string; pictures: string; results: Record<string, unknown>; cost: () => number; left: () => number; message: () => void; say: (line: string) => void;
}) {
  const { events, hostId } = computer;
  const { page } = await appWindow({ main: computer.main as never, preview: computer.preview as never, lease: "zd-1/0123456789ab", personal: randomUUID() });
  page.setDefaultTimeout(20_000);
  let shot = 0, before = Date.now();
  // What a person typed is on screen by design. A picture leaves it out, so that any other place it appears in shows.
  const picture = (what: string) => page.screenshot({ path: join(pictures, `${String(++shot).padStart(2, "0")}-${what.replace(/[^a-z]+/gi, "-")}.png`), mask: [page.getByText(new RegExp(planted))] }).catch(() => {});
  const step = async (what: string, work: () => Promise<unknown>) => {
    try {
      const note = await work(), used = cost();
      say(`${agent}: ok ${what} (${Math.round((Date.now() - before) / 100) / 10}s, $${used})${note ? `: ${typeof note === "string" ? note : JSON.stringify(note)}` : ""}`);
      results[what] = "ok";
      if (used > left()) throw new Error("Stopped before the limit");
    } catch (error) { results[what] = "failed"; results.lastEvents = order().slice(-14); results.lastToolAnswer = computer.toolAnswers.at(-1); await picture(`failed-${what}`); throw new Error(`${what}: ${String(error).slice(0, 700)}`, { cause: error }); }
    await picture(what);
    before = Date.now();
  };
  const button = (text: string | RegExp) => page.getByRole("button", { name: text, ...(typeof text === "string" && { exact: true }) }).filter({ visible: true }).first();
  const card = () => page.locator("[data-permission-card]").filter({ visible: true }).last(), box = () => page.getByRole("textbox", { name: "Message" }).filter({ visible: true }).last();
  const told = () => events.flatMap(event => event.kind === "event" && event.hostId === hostId ? [event.event] : []);
  const order = () => told().flatMap(event => event.kind === "message" ? [`message ${event.state}`] : event.kind === "queue" ? [event.paused ? `paused: ${event.paused.reason}` : "not paused"]
    : event.kind === "done" ? [`ended: ${event.stopReason}`] : event.kind === "permission" ? ["asked"] : event.kind === "update" && event.update.sessionUpdate === "tool_call" ? ["tool"] : []);
  const ends = () => told().flatMap(event => event.kind === "done" ? [event.stopReason] : []);
  /** Answers what it asks, until the turn ends. Returns how often it asked. */
  const finish = async (from: number, answer: "Approve" | "Deny" | null, wanted = "end_turn") => {
    let asked = 0;
    for (const until = Date.now() + 120_000; ends().length === from; await page.waitForTimeout(200)) {
      if (Date.now() > until) throw new Error("The turn never ended");
      if (!await card().isVisible()) continue;
      if (!answer) throw new Error("It asked, though nothing needed asking");
      await card().getByRole("button", { name: answer === "Approve" ? /^Approve once/ : /^(Deny|Reject|No)/ }).first().click();
      await card().waitFor({ state: "hidden" }).catch(() => undefined);
      asked++;
    }
    expect(ends().slice(from)).toEqual([wanted]);
    return asked;
  };
  const send = async (text: string) => { message(); await box().fill(text); await box().press("Enter"); await page.getByText(text, { exact: true }).filter({ visible: true }).last().waitFor(); };
  const turn = async (text: string, answer: "Approve" | "Deny" | null, wanted?: string) => { const from = ends().length; await send(text); return finish(from, answer, wanted); };
  /** From the start screen: turns the switch on and connects. */
  const open = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).last().click();
    await page.getByText("Internal", { exact: true }).first().click();
    const toggle = page.getByRole("switch", { name: "Remote workspaces" });
    if (await toggle.getAttribute("aria-checked") !== "true") await toggle.click();
    await page.getByText("Machines", { exact: true }).first().click();
    await connect();
  };
  const machines = async () => { await page.getByRole("button", { name: "Settings", exact: true }).last().click(); await page.getByText("Machines", { exact: true }).first().click(); await button("Add machine").waitFor(); };
  const online = () => page.getByText("Online", { exact: true }).first();
  const connect = async () => {
    await button(/^More actions for studio/).click();
    await page.getByRole("menuitem", { name: "Connect", exact: true }).click();
    await online().waitFor({ timeout: 40_000 });
  };
  /** From Settings: a new workspace there with this agent and its first message. Returns whether its small model was offered. */
  const create = async (prompt: string) => {
    await button("Back").click();
    await button(/^(Create|New workspace|Create workspace)/).click();
    await button("Run on").click();
    await page.getByRole("menuitem").filter({ hasText: /^studio/ }).first().click();
    await page.locator("[data-remote-create]").waitFor();
    await button(/^Model: /).click();
    const models = page.locator("[data-model-picker-panel]"), wanted = models.locator(`[data-value="${agent}:${MODELS[agent]}"]`), standard = models.locator(`[data-value="${agent}:"]`);
    await wanted.or(standard).first().waitFor();
    await page.waitForTimeout(3_000);
    // A computer lists its models once an agent had a session there. Until then this home's own default is the small one.
    const listed = await wanted.count() > 0;
    await (listed ? wanted : standard).first().click();
    const from = ends().length;
    message();
    await page.getByRole("textbox", { name: "Prompt" }).fill(prompt);
    await page.locator("[data-remote-create]").getByRole("button", { name: "Create", exact: true }).click();
    await finish(from, null);
    return listed;
  };
  return { page, picture, step, button, card, box, told, order, ends, finish, send, turn, machines, online, connect, open, create, close: () => page.close() };
}
export type AgentWindow = Awaited<ReturnType<typeof agentWindow>>;
