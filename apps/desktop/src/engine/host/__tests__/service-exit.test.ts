import { expect, it } from "vitest";
import { isPermanentServiceExit, PERMANENT_SERVICE_EXITS, SERVICE_EXIT } from "../service-exit";

it("pins every service exit code, since service definitions and the mirror runner depend on the numbers", () => {
  expect(SERVICE_EXIT).toEqual({
    stopped: 0, failed: 1, usage: 2, relayRoomGone: 4, needsSignIn: 5, ended: 6, unlockUnavailable: 7, needsAttention: 8, retryLater: 75,
  });
  expect(Object.isFrozen(SERVICE_EXIT)).toBe(true);
  expect(new Set(Object.values(SERVICE_EXIT)).size).toBe(Object.keys(SERVICE_EXIT).length);
  expect(Object.values(SERVICE_EXIT)).not.toContain(3);
});

it("marks exactly the codes a service manager must not restart after as permanent", () => {
  expect(PERMANENT_SERVICE_EXITS).toEqual([2, 4, 5, 6, 7, 8]);
  expect(Object.isFrozen(PERMANENT_SERVICE_EXITS)).toBe(true);
  for (const code of [0, 1, 75]) expect(isPermanentServiceExit(code)).toBe(false);
  for (const code of PERMANENT_SERVICE_EXITS) expect(isPermanentServiceExit(code)).toBe(true);
  expect(isPermanentServiceExit(3)).toBe(false);
});
