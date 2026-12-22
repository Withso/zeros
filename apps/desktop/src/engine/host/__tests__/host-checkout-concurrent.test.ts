import { expect, it, vi } from "vitest";
import { checkout } from "./host-checkout-fixture";

/** Calls `change` once a read has noted the state it began from, for each of the first `times` reads. */
function duringReads(port: object, times: number, change: () => void) {
  const target = port as { stillInPlace(proof: unknown): boolean }, real = target.stillInPlace.bind(port);
  let looks = 0;
  const spy = vi.spyOn(target, "stillInPlace").mockImplementation(proof => {
    if (++looks === 2 && times-- > 0) { looks = 0; change(); }
    return real(proof);
  });
  return () => spy.mockRestore();
}

it("reads again when a teammate commits while a read runs, instead of failing it", async () => {
  const c = await checkout();
  let head = "";
  const restore = duringReads(c.port, 1, () => { head = c.commitIn(c.path, { "theirs.txt": "theirs" }, "Theirs"); });
  const log = await c.port.readCheckout(c.nativeWorkspaceId, "web", { operation: "git.log", params: {} }) as { commits: { sha: string }[] } | null;
  restore();
  expect(head).not.toBe("");
  expect(log?.commits[0]?.sha).toBe(head);
});

it("answers nothing for a checkout that never holds still", async () => {
  const c = await checkout();
  let count = 0;
  const restore = duringReads(c.port, 50, () => { c.commitIn(c.path, { "churn.txt": String(count++) }, "churn"); });
  const log = await c.port.readCheckout(c.nativeWorkspaceId, "web", { operation: "git.log", params: {} }).catch(() => null);
  restore();
  expect([log, count]).toEqual([null, 3]);
});
