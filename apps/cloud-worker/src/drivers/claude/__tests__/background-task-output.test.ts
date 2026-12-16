import { afterEach, expect, it } from "vitest";
import { ClaudeDriver } from "../driver";
import { harness, input, result, text } from "./fake-query";

const drivers: ClaudeDriver[] = [];
afterEach(async () => { for (const driver of drivers.splice(0)) await driver.dispose(); });
async function started() {
  const h = harness();
  const driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: { PATH: "/usr/bin", HOME: "/fixture/home" } });
  drivers.push(driver);
  await driver.open(input);
  const turn = driver.prompt(text("start a dev server")), query = h.queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  return { driver, query: query as typeof query & { getTaskOutput?: (taskId: string) => Promise<unknown> } };
}

it("reads a background task's output tail on the live query", async () => {
  const { driver, query } = await started();
  query.getTaskOutput = async (taskId: string) => ({ output: `${taskId}: ready\n`, total_bytes: 9000, truncated: true });
  await expect(driver.readBackgroundTaskOutput("task-1"))
    .resolves.toEqual({ taskId: "task-1", output: "task-1: ready\n", totalBytes: 9000, truncated: true });
});

it("keeps provider error text private and names an older Claude", async () => {
  const { driver, query } = await started();
  await expect(driver.readBackgroundTaskOutput("task-1")).rejects.toThrow("This Claude version cannot show background task output.");
  query.getTaskOutput = async () => { throw new Error("ENOENT /private/path"); };
  await expect(driver.readBackgroundTaskOutput("task-1")).rejects.toThrow("Claude could not read that background task's output.");
});
