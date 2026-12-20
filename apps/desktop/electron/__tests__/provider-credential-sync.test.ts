import { describe, expect, it, vi } from "vitest";
import {
  ENGINE_READ_START_CAP_MS,
  EngineAppliedSync,
  ProviderCredentialSync,
  acceptEngineAuthority,
} from "../provider-credential-sync";
import { engineLocalAuthorityControlLine } from "../../src/engine/agents/gateway/vault-persist";

describe("engine-applied host updates", () => {
  it("finishes only on its own acknowledgment type", async () => {
    const sync = new EngineAppliedSync(
      "engine.agentControlAvailabilityApplied",
      "The engine did not confirm.",
    );
    const child = {};
    const writes: string[] = [];
    const done = vi.fn();
    const sending = sync.send(child, (id) => writes.push(id)).then(done);
    expect(
      sync.acknowledge(child, {
        type: "engine.providerCredentialsApplied",
        requestId: writes[0],
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    expect(
      sync.acknowledge(child, {
        type: "engine.agentControlAvailabilityApplied",
        requestId: writes[0],
      }),
    ).toBe(true);
    await sending;
    expect(done).toHaveBeenCalledOnce();
  });
});

describe("private engine credential acknowledgment", () => {
  it("waits for the exact request and engine generation before finishing a switch", async () => {
    const sync = new ProviderCredentialSync();
    const child = {};
    const writes: string[] = [];
    const done = vi.fn();
    const sending = sync.send(child, (id) => writes.push(id)).then(done);
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    sync.acknowledge(
      {},
      { type: "engine.providerCredentialsApplied", requestId: writes[0] },
    );
    sync.acknowledge(child, {
      type: "engine.providerCredentialsApplied",
      requestId: "stale",
    });
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    sync.acknowledge(child, {
      type: "engine.providerCredentialsApplied",
      requestId: writes[0],
    });
    await sending;
    expect(done).toHaveBeenCalledOnce();
  });
  it("bounds a lost acknowledgment and hides write errors", async () => {
    vi.useFakeTimers();
    try {
      const sync = new ProviderCredentialSync();
      const child = {};
      sync.listening(child);
      const sending = sync.send(child, () => {});
      const rejected = expect(sending).rejects.toThrow("did not confirm");
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
      await expect(
        sync.send({}, () => {
          throw new Error("private credential");
        }),
      ).rejects.toThrow("engine connection changed");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an engine still starting", () => {
  // A cold launch spends longer than the deadline before the engine reads its
  // host lines; the update is buffered and confirmed once it does.
  it("starts the deadline when the engine reads host lines", async () => {
    vi.useFakeTimers();
    try {
      const sync = new EngineAppliedSync(
        "engine.agentControlAvailabilityApplied",
        "The engine did not confirm the agent control change.",
      );
      const child = {};
      const writes: string[] = [];
      const done = vi.fn();
      const failed = vi.fn();
      const sending = sync.send(child, (id) => writes.push(id)).then(done, failed);
      await vi.advanceTimersByTimeAsync(13_000);
      expect(failed).not.toHaveBeenCalled();
      sync.listening(child);
      await vi.advanceTimersByTimeAsync(1_000);
      sync.acknowledge(child, {
        type: "engine.agentControlAvailabilityApplied",
        requestId: writes[0],
      });
      await sending;
      expect(done).toHaveBeenCalledOnce();
      expect(failed).not.toHaveBeenCalled();

      const late = sync.send(child, () => {});
      const rejected = expect(late).rejects.toThrow("did not confirm");
      await vi.advanceTimersByTimeAsync(10_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails at once when that engine exits before confirming", async () => {
    const sync = new ProviderCredentialSync();
    const child = {};
    const other = sync.send({}, () => {});
    const sending = sync.send(child, () => {});
    sync.closed(child);
    await expect(sending).rejects.toThrow("engine connection changed");
    let settled = false;
    void other.finally(() => { settled = true; }).catch(() => {});
    await Promise.resolve();
    expect(settled).toBe(false);
  });

  // A hung startup, or an engine whose authority line main never recognized, must not leave the person's change
  // pending until the engine exits (the startup timeout is 10 minutes).
  it("fails an update the engine has not started reading within the startup cap", async () => {
    vi.useFakeTimers();
    try {
      const sync = new ProviderCredentialSync();
      const failed = vi.fn();
      void sync.send({}, () => {}).catch(failed);
      await vi.advanceTimersByTimeAsync(ENGINE_READ_START_CAP_MS - 1);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(failed).toHaveBeenCalledOnce();
      expect(String(failed.mock.calls[0]![0])).toContain("did not confirm");
      expect(ENGINE_READ_START_CAP_MS).toBeLessThanOrEqual(2 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives an update the engine starts reading just before the cap its full deadline", async () => {
    vi.useFakeTimers();
    try {
      const sync = new ProviderCredentialSync();
      const child = {};
      const failed = vi.fn();
      void sync.send(child, () => {}).catch(failed);
      await vi.advanceTimersByTimeAsync(ENGINE_READ_START_CAP_MS - 1_000);
      sync.listening(child);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(failed).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  // Main's fd 3 reader: the line the engine itself publishes before reading host lines starts every sync's deadline.
  it("starts both syncs' deadlines on the engine's own launch authority line, and on nothing else", async () => {
    vi.useFakeTimers();
    try {
      const credentials = new ProviderCredentialSync();
      const control = new EngineAppliedSync("engine.agentControlAvailabilityApplied", "The engine did not confirm the agent control change.");
      const child = {};
      const failed = vi.fn();
      void credentials.send(child, () => {}).catch(failed);
      void control.send(child, () => {}).catch(failed);
      expect(acceptEngineAuthority(JSON.stringify({ type: "engine.heartbeat" }), child, [credentials, control])).toBeNull();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failed).not.toHaveBeenCalled();
      const token = "a".repeat(64);
      expect(acceptEngineAuthority(engineLocalAuthorityControlLine(token).trimEnd(), child, [credentials, control])).toBe(token);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(failed).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
