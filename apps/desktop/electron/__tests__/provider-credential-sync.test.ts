import { describe, expect, it, vi } from "vitest";
import {
  EngineAppliedSync,
  ProviderCredentialSync,
} from "../provider-credential-sync";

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
});
