import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { openMacConnector } from "../mac-connector";

it("runs the connector with an empty environment over private IPC and reports a kill without taking the engine down", async () => {
  const child = spawn(process.execPath, ["-e", `
    process.on('message', message => {
      if (message.channel !== "mac-relay" || message.action !== "start") return;
      process.send({ channel: "mac-relay", action: "ready", id: 1 });
    });
  `], { serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], env: {} });
  const launch = vi.fn(() => child);
  const ready = vi.fn();
  const stop = new AbortController();
  try {
    const link = openMacConnector({
      origin: "https://zeros-relay-staging.example.workers.dev", directoryOrigin: "https://example.test", saved: null, signal: stop.signal,
      issuer: vi.fn(), save: vi.fn(), ready, start: vi.fn(), publish: vi.fn(), refused: vi.fn(),
    }, launch);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
    expect(launch.mock.calls[0]).toEqual([process.execPath, ["mac-relay"], {
      cwd: "/", env: {}, serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
    }]);
    const died = once(child, "exit");
    child.kill("SIGKILL");
    await died;
    await link.ended;
    expect(process.pid).toBeGreaterThan(1);
  } finally { stop.abort(); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
});
