import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({
  sessionVerdicts: "off", startSessionVerdicts: vi.fn(), sessionVerdictsStop: vi.fn(async () => {}),
  role: "combined", channel: "alpha", cloudEnabled: false, promptOutbox: false, presenceLease: false, relayLease: false, deployDrain: false, drainSeconds: 0, authEventsPush: false, workosEnabled: true, maintenance: false, migrationState: "current",
  apiPool: { query: vi.fn(), connect: vi.fn(), end: vi.fn() },
  workerPool: { query: vi.fn(), connect: vi.fn(), end: vi.fn() },
  listenerPool: { query: vi.fn(), connect: vi.fn(), end: vi.fn() },
  lockPool: { query: vi.fn(), connect: vi.fn(), end: vi.fn() },
  leasePool: { query: vi.fn(), connect: vi.fn(), end: vi.fn(), on: vi.fn() },
  processLease: { expire: vi.fn(async () => {}), drain: vi.fn() },
  drain: { start: vi.fn(async (_ms: number) => {}) },
  createPool: vi.fn(), serve: vi.fn(), createApp: vi.fn(() => ({ fetch: vi.fn() })),
  startWorkos: vi.fn(), workos: { notify: vi.fn(), stop: vi.fn(async () => {}) },
  notifications: vi.fn(), stopNotifications: vi.fn(async () => {}),
  securityConstructor: vi.fn(), securityStart: vi.fn(), securityNotify: vi.fn(), securityStop: vi.fn(async () => {}),
  brokerConstructor: vi.fn(), broker: { stop: vi.fn(async () => {}) },
  cloud: vi.fn(), lifecycle: { start: vi.fn() }, lifecycleStop: vi.fn(async () => {}),
  startLocalCommands: vi.fn(), localCommandsStop: vi.fn(async () => {}), localCommandSignals: { close: vi.fn(async () => {}) }, stopHandoverSignals: vi.fn(async () => {}),
  teamSharing: { signals: { close: vi.fn(async () => {}) } },
  api: { credentials: { close: vi.fn(async () => {}) }, service: {} },
  runtimeUpdates: { close: vi.fn() },
  stopLiveRecovery: vi.fn(async () => {}),
  loginChanges: { stop: vi.fn(async () => {}) }, relay: { close: vi.fn(), handleUpgrade: vi.fn() },
  promptChanges: { stop: vi.fn(async () => {}) }, promptSignals: { wakeAll: vi.fn() },
  routes: {}, proxy: {}, server: { on: vi.fn(), close: vi.fn() },
  channels: { development: true, alpha: true, production: true } as Record<string, boolean>,
}));
// Mutable so a case can pause one channel; the policy reads it per call.
vi.mock("./cloud/channels.json", () => ({ default: f.channels }));
vi.mock("./config.js", async original => {
  const actual = await original<typeof import("./config.js")>();
  const { workosTestEnv } = await import("./test-workos-env.js");
  const { hostedTestEnv } = await import("./test-hosted-env.js");
  return { ...actual, loadConfig: () => {
    const config = actual.loadConfig({
      DATABASE_URL: "postgres://fixture@localhost/test_boot", DATABASE_MIGRATIONS_ON_BOOT: "false",
      ...workosTestEnv(), AUTH_AUDIENCE: "https://api.example.test", ...hostedTestEnv(),
      ...(f.channel === "development" ? { REMOTE_RELAY_SECRET: undefined } : {}),
      CONTROL_PLANE_PROCESS_ROLE: f.role, RAILWAY_ENVIRONMENT_NAME: f.channel, CONTROL_PLANE_DRAIN_SECONDS: String(f.drainSeconds),
    });
    return { ...config, databaseMaintenanceMode: f.maintenance, authEventsPush: f.authEventsPush, sessionVerdicts: f.sessionVerdicts,
      workerEventScheduling: false, remoteMachines: undefined,
      cloudV2: config.cloudV2 && f.cloudEnabled ? { ...config.cloudV2, promptOutbox: f.promptOutbox,
        devicePresenceLease: f.presenceLease, relayClientLease: f.relayLease, deployDrain: f.deployDrain } : null,
      ...(f.workosEnabled ? {} : { workos: null }), workerPollIntervalsMs: { workos: 2_000, security: 3_000 } };
  } };
});
vi.mock("./db.js", async original => ({ ...(await original<typeof import("./db.js")>()), createPool: f.createPool }));
vi.mock("./migrate.js", async original => ({ ...(await original<typeof import("./migrate.js")>()),
  verifyMigrations: async () => ({ ran: [], status: { state: f.migrationState, migration: "fixture", dependentRuntime: "fixture" } }),
}));
vi.mock("./email.js", () => ({ loadEmailConfig: () => ({ from: null, apiKey: null }), sendEmailStrict: vi.fn() }));
vi.mock("./app.js", () => ({ createApp: f.createApp }));
vi.mock("./workos-provider.js", () => ({ RailwayWorkOSProvider: class {} }));
vi.mock("./workos-sync-runtime.js", () => ({ startWorkOSSyncRuntime: f.startWorkos }));
vi.mock("./security-events.js", () => ({
  PostgresSecurityEventBroker: class { constructor(pool: unknown, options: unknown) { f.brokerConstructor(pool, options); return f.broker; } },
  SecurityEventPublisher: class {
    constructor(...args: unknown[]) { f.securityConstructor(...args); }
    start = f.securityStart; notify = f.securityNotify;
  },
}));
vi.mock("./worker-notifications.js", () => ({ startWorkerNotifications: f.notifications }));
vi.mock("./cloud/composition.js", () => ({ createCloudV2: f.cloud }));
vi.mock("./session-verdicts.js", () => ({ startSessionVerdicts: f.startSessionVerdicts }));
vi.mock("@hono/node-server", () => ({ serve: f.serve }));

let oldTerm: ReturnType<typeof process.listeners>, oldInt: ReturnType<typeof process.listeners>;
beforeEach(() => {
  vi.resetModules(); vi.clearAllMocks(); vi.useFakeTimers();
  f.sessionVerdicts = "off";
  f.startSessionVerdicts.mockImplementation((mode: string) => mode === "off" ? undefined : { verdicts: { mode }, stop: f.sessionVerdictsStop });
  f.role = "combined"; f.channel = "alpha"; f.cloudEnabled = false; f.promptOutbox = false; f.presenceLease = false; f.relayLease = false; f.deployDrain = false; f.drainSeconds = 0; f.authEventsPush = false; f.workosEnabled = true; f.maintenance = false; f.migrationState = "current";
  Object.assign(f.channels, { development: true, alpha: true, production: true });
  oldTerm = process.listeners("SIGTERM"); oldInt = process.listeners("SIGINT");
  for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool, f.leasePool]) {
    pool.query.mockImplementation(() => { throw new Error("unexpected database query"); });
    pool.connect.mockImplementation(() => { throw new Error("unexpected database acquisition"); });
  }
  f.createPool.mockImplementation((_url, options) => options.workload === "worker" ? f.workerPool : options.workload === "listener" ? f.listenerPool
    : options.workload === "advisory-lock" ? f.lockPool : options.workload === "lease" ? f.leasePool : f.apiPool);
  f.startWorkos.mockReturnValue(f.workos); f.securityStart.mockReturnValue(f.securityStop);
  f.notifications.mockReturnValue(f.stopNotifications); f.lifecycle.start.mockReturnValue(f.lifecycleStop);
  f.startLocalCommands.mockReturnValue(f.localCommandsStop);
  f.cloud.mockImplementation((config, _pool, roles) => config.cloudV2 ? {
    routes: f.routes, proxy: f.proxy, api: f.api, connections: f.relay, workers: {}, relay: roles.relay ? f.relay : null,
    lifecycle: roles.lifecycle ? f.lifecycle : null, loginChanges: roles.relay ? f.loginChanges : null,
    runtimeUpdates: f.runtimeUpdates, stopLiveRecovery: f.stopLiveRecovery,
    startLocalCommands: roles.lifecycle ? f.startLocalCommands : () => async () => {}, localCommandSignals: f.localCommandSignals, stopHandoverSignals: f.stopHandoverSignals,
    startAuthority: () => async () => {},
    startOrganizationLimits: () => async () => {},
    teamSharing: f.teamSharing, ...(config.cloudV2.devicePresenceLease || config.cloudV2.relayClientLease ? { processLease: f.processLease } : {}),
    ...(config.cloudV2.deployDrain ? { deployDrain: f.drain } : {}),
    promptChanges: config.cloudV2.promptOutbox ? f.promptChanges : null, promptSignals: f.promptSignals,
  } : null);
  f.serve.mockImplementation((_options, ready) => { ready({ port: 8080 }); return f.server; });
  f.server.close.mockImplementation(callback => callback());
  vi.spyOn(console, "log").mockImplementation(() => {}); vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  for (const listener of process.listeners("SIGTERM")) if (!oldTerm.includes(listener)) process.removeListener("SIGTERM", listener);
  for (const listener of process.listeners("SIGINT")) if (!oldInt.includes(listener)) process.removeListener("SIGINT", listener);
  vi.useRealTimers(); vi.restoreAllMocks();
});

describe("account workers and cloud v2 boot composition", () => {
  it.each(["api", "realtime"])("runs no account, security publication or VM lifecycle workers in the %s role", async role => {
    f.role = role; f.cloudEnabled = true;
    await import("./index.js"); await vi.advanceTimersByTimeAsync(120_000);
    expect(f.startWorkos).not.toHaveBeenCalled(); expect(f.securityStart).not.toHaveBeenCalled();
    expect(f.notifications).not.toHaveBeenCalled(); expect(f.lifecycle.start).not.toHaveBeenCalled();
    expect(f.startLocalCommands).not.toHaveBeenCalled();
    expect(f.createPool.mock.calls.map(call => call[1].workload).sort()).toEqual(["api", "listener"]);
    expect(f.cloud).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.apiPool,
      { relay: role === "realtime", lifecycle: false }, f.broker, f.listenerPool);
    expect(f.createApp.mock.calls[0]![3]).toMatchObject({ securityEventBroker: f.broker });
    if (role === "api") expect(f.createApp.mock.calls[0]![3]).toMatchObject({ cloudApi: f.api });
    else expect(f.createApp.mock.calls[0]![3]).not.toHaveProperty("cloudApi");
  });

  it("starts AUTH_SESSION_VERDICTS on the listener pool with cloudPool's proof, hands it to the API, and stops it", async () => {
    f.role = "api"; f.sessionVerdicts = "on";
    await import("./index.js");
    expect(f.startSessionVerdicts).toHaveBeenCalledExactlyOnceWith("on", f.listenerPool, { pool: f.apiPool });
    expect(f.createApp.mock.calls[0]![3]).toMatchObject({ sessionVerdicts: { mode: "on" } });
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    const shutdown = process.listeners("SIGTERM").find(listener => !oldTerm.includes(listener))!;
    shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(0);
    expect(f.sessionVerdictsStop).toHaveBeenCalledOnce();
  });

  it.each([["off", "api"], ["on", "worker"]])("does not start AUTH_SESSION_VERDICTS when %s in the %s role", async (mode, role) => {
    f.role = role; f.sessionVerdicts = mode;
    await import("./index.js");
    if (role === "worker") expect(f.startSessionVerdicts).not.toHaveBeenCalled();
    expect(f.createApp.mock.calls[0]?.[3] ?? {}).not.toHaveProperty("sessionVerdicts");
  });

  it("starts after at most twenty seconds when project preparation is blocked", async () => {
    f.cloudEnabled = true;
    const compose = f.cloud.getMockImplementation()!;
    const preparing = Promise.withResolvers<void>();
    f.cloud.mockImplementationOnce((...args) => {
      preparing.resolve();
      return { ...compose(...args), projectsPrepared: new Promise<void>(() => {}) };
    });
    const started = import("./index.js");
    await preparing.promise;
    await vi.advanceTimersByTimeAsync(19_999);
    expect(f.serve).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.serve).toHaveBeenCalledOnce();
    await started;
    expect(vi.mocked(console.warn).mock.calls.filter(([line]) => String(line).includes("project preparation"))).toHaveLength(1);
  });

  it("uses the worker pool and keeps account work enabled without cloud", async () => {
    f.role = "worker";
    await import("./index.js");
    expect(f.createPool.mock.calls.map(call => call[1].workload).sort()).toEqual(["listener", "worker"]);
    expect(f.startWorkos).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pool: f.workerPool }));
    expect(f.securityConstructor).toHaveBeenCalledExactlyOnceWith(f.workerPool, console, { intervalMs: 3_000 });
    expect(f.notifications.mock.calls[0]![0]).toBe(f.listenerPool);
    expect(f.lifecycle.start).not.toHaveBeenCalled();
  });

  it("registers WorkOS/security wakes and retains explicit polling overrides", async () => {
    await import("./index.js");
    expect(f.startWorkos).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pool: f.workerPool, intervalMs: 2_000, deletionLifecycleEnabled: true }));
    const handlers = f.notifications.mock.calls[0]![1] as Record<string, () => void>;
    expect(Object.keys(handlers).sort()).toEqual(["security", "workos"]);
    handlers.workos!(); handlers.security!();
    expect(f.workos.notify).toHaveBeenCalledOnce(); expect(f.securityNotify).toHaveBeenCalledOnce();
    expect(f.brokerConstructor).toHaveBeenCalledExactlyOnceWith(f.listenerPool, { securityScopes: true });
    expect(f.apiPool.query).not.toHaveBeenCalled(); expect(f.apiPool.connect).not.toHaveBeenCalled();
  });

  it.each(["alpha", "production"])("preserves shared security while cloud is paused on %s", async channel => {
    f.channel = channel; f.cloudEnabled = true; f.workosEnabled = false; f.channels[channel] = false;
    await import("./index.js");
    expect(f.cloud).toHaveBeenCalledWith(expect.objectContaining({ cloudV2: null }), f.workerPool, expect.anything(), f.broker, f.listenerPool);
    expect(f.lifecycle.start).not.toHaveBeenCalled(); expect(f.securityStart).toHaveBeenCalledOnce();
    expect(Object.keys(f.notifications.mock.calls[0]![1])).toEqual(["security"]);
    expect(f.createApp.mock.calls[0]![3]).toMatchObject({ securityEventBroker: f.broker });
  });

  it.each(["alpha", "production"])("runs the cloud v2 lifecycle on %s once its channel allows cloud", async channel => {
    f.channel = channel; f.cloudEnabled = true;
    await import("./index.js");
    expect(f.cloud).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cloudV2: expect.anything() }), f.workerPool,
      { relay: true, lifecycle: true }, f.broker, f.listenerPool, f.lockPool);
    expect(f.lifecycle.start).toHaveBeenCalledOnce();
    expect(f.startLocalCommands).toHaveBeenCalledOnce();
  });

  it("pauses deletion and cloud runtime at a controlled migration boundary", async () => {
    f.migrationState = "controlled_migration_pending"; f.cloudEnabled = true;
    await import("./index.js");
    expect(f.startWorkos).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deletionLifecycleEnabled: false }));
    expect(f.securityStart).not.toHaveBeenCalled(); expect(f.notifications).not.toHaveBeenCalled();
    expect(f.cloud).not.toHaveBeenCalled();
  });

  it("starts no background work in maintenance mode", async () => {
    f.maintenance = true; f.cloudEnabled = true;
    await import("./index.js");
    expect(f.startWorkos).not.toHaveBeenCalled(); expect(f.securityStart).not.toHaveBeenCalled();
    expect(f.notifications).not.toHaveBeenCalled(); expect(f.cloud).not.toHaveBeenCalled();
  });

  it("shares the broker with v2 and stops listeners before draining all owned pools", async () => {
    f.cloudEnabled = true; f.promptOutbox = true;
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./index.js");
    // Cloud Computer build locks get their own pool, only where the lifecycle runs.
    expect(f.createPool.mock.calls.map(call => call[1].workload).sort()).toEqual(["advisory-lock", "api", "listener", "worker"]);
    expect(f.cloud).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.workerPool, { relay: true, lifecycle: true }, f.broker, f.listenerPool, f.lockPool);
    expect(f.lifecycle.start).toHaveBeenCalledOnce();
    let releasePromptListener!: () => void;
    let releaseApiUsage!: () => void;
    let releaseLocalCommands!: () => void;
    let releaseTeamSharing!: () => void;
    let releaseLiveRecovery!: () => void;
    f.promptChanges.stop.mockImplementationOnce(() => new Promise<void>(resolve => { releasePromptListener = resolve; }));
    f.api.credentials.close.mockImplementationOnce(() => new Promise<void>(resolve => { releaseApiUsage = resolve; }));
    f.localCommandsStop.mockImplementationOnce(() => new Promise<void>(resolve => { releaseLocalCommands = resolve; }));
    f.teamSharing.signals.close.mockImplementationOnce(() => new Promise<void>(resolve => { releaseTeamSharing = resolve; }));
    f.stopLiveRecovery.mockImplementationOnce(() => new Promise<void>(resolve => { releaseLiveRecovery = resolve; }));
    const shutdown = process.listeners("SIGTERM").find(listener => !oldTerm.includes(listener))!;
    shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(0);
    expect(f.runtimeUpdates.close).toHaveBeenCalledOnce();
    expect(f.runtimeUpdates.close).toHaveBeenCalledBefore(f.relay.close);
    expect(f.relay.close).toHaveBeenCalledOnce(); expect(f.lifecycleStop).toHaveBeenCalledOnce();
    expect(f.loginChanges.stop).toHaveBeenCalledOnce(); expect(f.broker.stop).toHaveBeenCalledOnce();
    expect(f.stopNotifications).toHaveBeenCalledOnce(); expect(f.workos.stop).toHaveBeenCalledOnce(); expect(f.securityStop).toHaveBeenCalledOnce();
    expect(f.promptSignals.wakeAll).toHaveBeenCalledOnce(); expect(f.promptChanges.stop).toHaveBeenCalledOnce();
    expect(f.api.credentials.close).toHaveBeenCalledOnce();
    expect(f.localCommandSignals.close).toHaveBeenCalledOnce(); expect(f.localCommandsStop).toHaveBeenCalledOnce(); expect(f.stopHandoverSignals).toHaveBeenCalledOnce();
    expect(f.teamSharing.signals.close).toHaveBeenCalledOnce();
    expect(f.stopLiveRecovery).toHaveBeenCalledOnce();
    expect(f.promptSignals.wakeAll.mock.invocationCallOrder[0]).toBeLessThan(f.server.close.mock.invocationCallOrder[0]!);
    for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool]) expect(pool.end).not.toHaveBeenCalled();
    releasePromptListener(); await vi.advanceTimersByTimeAsync(0);
    for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool]) expect(pool.end).not.toHaveBeenCalled();
    releaseApiUsage(); await vi.advanceTimersByTimeAsync(0);
    for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool]) expect(pool.end).not.toHaveBeenCalled();
    releaseLocalCommands(); await vi.advanceTimersByTimeAsync(0);
    for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool]) expect(pool.end).not.toHaveBeenCalled();
    releaseTeamSharing(); await vi.advanceTimersByTimeAsync(0);
    for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool]) expect(pool.end).not.toHaveBeenCalled();
    releaseLiveRecovery(); await vi.advanceTimersByTimeAsync(0);
    for (const pool of [f.apiPool, f.workerPool, f.listenerPool, f.lockPool]) expect(pool.end).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("gives a process lease its own pool only when the flag is on, ends the lease on SIGTERM and drains its pool last", async () => {
    f.cloudEnabled = true; f.presenceLease = true;
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./index.js");
    expect(f.createPool.mock.calls.map(call => call[1].workload).sort()).toEqual(["advisory-lock", "api", "lease", "listener", "worker"]);
    expect(f.cloud).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.workerPool, { relay: true, lifecycle: true }, f.broker, f.listenerPool, f.lockPool, f.leasePool);
    const shutdown = process.listeners("SIGTERM").find(listener => !oldTerm.includes(listener))!;
    shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(0);
    expect(f.processLease.expire).toHaveBeenCalledOnce();
    expect(f.processLease.expire.mock.invocationCallOrder[0]).toBeLessThan(f.leasePool.end.mock.invocationCallOrder[0]!);
    expect(f.leasePool.end).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("spreads closes over the drain window with CLOUD_V2_DEPLOY_DRAIN, refusing upgrades, and ends the lease only after it", async () => {
    f.cloudEnabled = true; f.presenceLease = true; f.deployDrain = true; f.drainSeconds = 20;
    let finish!: () => void;
    f.drain.start.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./index.js");
    const upgrade = f.server.on.mock.calls.find(call => call[0] === "upgrade")![1] as (request: unknown, socket: { destroy(): void }) => void;
    const shutdown = process.listeners("SIGTERM").find(listener => !oldTerm.includes(listener))!;
    shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(0);
    expect(f.drain.start).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(f.processLease.drain).toHaveBeenCalledOnce();
    const socket = { destroy: vi.fn() };
    upgrade({ url: "/v1/cloud-v2/account-stream", headers: {} }, socket);
    expect(socket.destroy).toHaveBeenCalledOnce();
    // Everything the draining connections rely on keeps running until the drain is over.
    await vi.advanceTimersByTimeAsync(14_000);
    expect([f.processLease.expire, f.relay.close, f.localCommandSignals.close, f.broker.stop, f.server.close].map(spy => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    finish(); await vi.advanceTimersByTimeAsync(0);
    expect(f.processLease.expire).toHaveBeenCalledOnce();
    expect(f.processLease.expire.mock.invocationCallOrder[0]).toBeLessThan(f.leasePool.end.mock.invocationCallOrder[0]!);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it.each([["the flag is off", false, 20], ["CONTROL_PLANE_DRAIN_SECONDS leaves no window", true, 5]])("closes at once when %s", async (_name, on, seconds) => {
    f.cloudEnabled = true; f.presenceLease = true; f.deployDrain = on; f.drainSeconds = seconds;
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    await import("./index.js");
    const shutdown = process.listeners("SIGTERM").find(listener => !oldTerm.includes(listener))!;
    shutdown("SIGTERM"); await vi.advanceTimersByTimeAsync(0);
    expect([f.drain.start.mock.calls.length, f.processLease.drain.mock.calls.length, f.processLease.expire.mock.calls.length]).toEqual([0, 0, 1]);
  });

  it("gives the relay client lease the same one pool", async () => {
    f.role = "realtime"; f.cloudEnabled = true; f.relayLease = true;
    await import("./index.js"); await vi.advanceTimersByTimeAsync(0);
    expect(f.createPool.mock.calls.filter(call => call[1].workload === "lease")).toHaveLength(1);
    expect(f.cloud).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.apiPool, { relay: true, lifecycle: false }, f.broker, f.listenerPool, undefined, f.leasePool);
  });

  it("gives a realtime process with the lease on its lease pool without a lock pool", async () => {
    f.role = "realtime"; f.cloudEnabled = true; f.presenceLease = true;
    await import("./index.js"); await vi.advanceTimersByTimeAsync(0);
    expect(f.cloud).toHaveBeenCalledExactlyOnceWith(expect.anything(), f.apiPool, { relay: true, lifecycle: false }, f.broker, f.listenerPool, undefined, f.leasePool);
  });

  it("proves the security broker's LISTEN session through the cloud pool only when AUTH_EVENTS_PUSH is on", async () => {
    f.authEventsPush = true;
    await import("./index.js"); await vi.advanceTimersByTimeAsync(0);
    expect(f.brokerConstructor).toHaveBeenCalledExactlyOnceWith(f.listenerPool, { securityScopes: true, deliveryProof: { pool: f.workerPool } });
  });
});
