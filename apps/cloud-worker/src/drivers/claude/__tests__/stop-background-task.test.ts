import { afterEach, expect, it } from "vitest";
import { ClaudeDriver } from "../driver";
import { SCHEDULED_WAKEUP_TASK_PREFIX } from "../translator";
import { harness, input, result, text } from "./fake-query";

const drivers: ClaudeDriver[] = [];
afterEach(async () => { for (const driver of drivers.splice(0)) await driver.dispose(); });
async function setup() {
  const h = harness();
  const driver = new ClaudeDriver({ query: h.query, executable: "/fixture/claude", environment: { PATH: "/usr/bin", HOME: "/fixture/home" } });
  drivers.push(driver);
  await driver.open(input);
  return { driver, ...h };
}

it("stops one native background task on the live query after the turn ends", async () => {
  const { driver, queries } = await setup();
  const turn = driver.prompt(text("start a dev server")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  await driver.stopBackgroundTask("task-1");
  expect(query.stoppedTasks).toEqual(["task-1"]);
  expect(query.closed).toBe(false);
});

it("explains when no Claude process owns the task", async () => {
  const { driver } = await setup();
  await expect(driver.stopBackgroundTask("task-1")).rejects.toThrow("That background task is no longer running.");
});

it("keeps provider error text private", async () => {
  const { driver, queries } = await setup();
  const turn = driver.prompt(text("start")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  query.stopTask = async () => { throw new Error("private native detail"); };
  await expect(driver.stopBackgroundTask("task-1")).rejects.toThrow("Claude could not stop that background task.");
});

it("leaves scheduled wake-ups to Stop, which retires the query", async () => {
  const { driver, queries } = await setup();
  const turn = driver.prompt(text("start")), query = queries[0], sent = await query.read();
  query.push(result(sent.uuid)); await turn;
  await expect(driver.stopBackgroundTask(`${SCHEDULED_WAKEUP_TASK_PREFIX}cron-1`)).rejects.toThrow("Stop the chat to cancel a wake-up.");
  expect(query.stoppedTasks).toEqual([]);
});
