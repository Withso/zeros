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
