import { expect, it } from "vitest";
import { start } from "./harness";
import { load } from "../load/run";
import { faults } from "../load/faults";

it("converges over WebSockets after retries, replacement and rollback", async () => {
  const h = await start();
  try {
    const result = await load(h, 30, 10, 8, 128);
    expect(result.n).toBe(640);
    expect(result.tickets).toBe(8);
    expect(result.rows).toBeLessThanOrEqual(5);
    expect(await faults(h)).toMatchObject({ resend: 2, burst: 20 });
  } finally {
    await h.close();
  }
}, 120000);

it("bounds the rows touched by saves, retries and maintenance in a populated room", async () => {
  const { measureGrown } = await import("../load/grown");
  const result = await measureGrown(100, 20000);
  expect(result.bytesPerReceipt).toBeLessThanOrEqual(60);
  for (const key of ["save", "repeat", "oldRepeat"] as const) expect(result[key].reads).toBeLessThan(100);
  for (const key of ["clean", "trim"] as const) expect(result[key].reads).toBeLessThan(600);
  expect(result.trim.writes).toBeGreaterThan(0);
}, 30000);
