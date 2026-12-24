import { expect, it, onTestFinished, vi } from "vitest";
import { signalProcessDomain, stopProcessDomain } from "../host-boundary";

/** A process domain that is gone once the signals in `endsOn` reach it; each signal in `refuses` fails first. */
function domain(endsOn: NodeJS.Signals[], refuses: NodeJS.Signals[] = []) {
  const sent: NodeJS.Signals[] = [];
  let alive = true;
  return {
    sent,
    exists: () => alive,
    signal: vi.fn(async (signal: NodeJS.Signals) => {
      sent.push(signal);
      if (refuses.includes(signal)) throw new Error("ERROR: This process can only be terminated forcefully (with /F option).");
      if (endsOn.includes(signal)) alive = false;
    }),
    gone: vi.fn(async () => !alive),
  };
}

it("asks a process domain to stop, then forces it after the grace period", async () => {
  const stopped = domain(["SIGTERM"]);
  expect(await stopProcessDomain(1, stopped)).toBe("stopped");
  expect(stopped.sent).toEqual(["SIGTERM"]);
  const forced = domain(["SIGKILL"]);
  expect(await stopProcessDomain(1, forced)).toBe("forced");
  expect(forced.sent).toEqual(["SIGTERM", "SIGKILL"]);
  const absent = domain([]);
  absent.exists = () => false;
  expect(await stopProcessDomain(1, absent)).toBe("absent");
  expect(absent.sent).toEqual([]);
});

it("on Windows, forces a tree that refused to be asked, as a console process without a window does", async () => {
  const tree = domain(["SIGKILL"], ["SIGTERM"]);
  expect(await stopProcessDomain(1, tree, "win32")).toBe("forced");
  expect(tree.sent).toEqual(["SIGTERM", "SIGKILL"]);
});

it("on Windows, fails only when the tree survives being forced", async () => {
  await expect(stopProcessDomain(7, domain([], ["SIGTERM"]), "win32")).rejects.toThrow("Host process domain 7 survived SIGKILL");
  await expect(stopProcessDomain(7, domain([], ["SIGTERM", "SIGKILL"]), "win32")).rejects.toThrow("forcefully");
});

it.each(["linux", "darwin"] as const)("on %s, a signal that fails still ends the stop", async platform => {
  const tree = domain(["SIGKILL"], ["SIGTERM"]);
  await expect(stopProcessDomain(1, tree, platform)).rejects.toThrow("forcefully");
  expect(tree.sent).toEqual(["SIGTERM"]);
});

it("on macOS, takes a refused signal for a group that has just ended, and lets the wait decide", async () => {
  const refuse = (code: string) => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => { throw Object.assign(new Error(`kill ${code}`), { code }); });
    onTestFinished(() => spy.mockRestore());
  };
  refuse("EPERM");
  await expect(signalProcessDomain(7, "SIGTERM", "darwin")).resolves.toBeUndefined();
  await expect(signalProcessDomain(7, "SIGTERM", "linux")).rejects.toThrow("kill EPERM");
  // One that is still there after being forced fails as before.
  const stays = { exists: () => true, signal: (signal: NodeJS.Signals) => signalProcessDomain(7, signal, "darwin"), gone: async () => false };
  await expect(stopProcessDomain(7, stays, "darwin")).rejects.toThrow("Host process domain 7 survived SIGKILL");
  refuse("EINVAL");
  await expect(signalProcessDomain(7, "SIGTERM", "darwin")).rejects.toThrow("kill EINVAL");
});
