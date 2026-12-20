import { once } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import { rehearsal, provision, stagingTarget } from "./staging-run";
import { bundle, config, startStage } from "./staging-worker";
import { localRuntime } from "./workerd";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The root test job installs Relay and workerd. Only explicit rehearsals
// use Wrangler from the independently installed website.
async function testStage(
  keys: ReturnType<typeof provision>,
  mode: true | "drain" = true,
) {
  const worker = await bundle(keys);
  onTestFinished(worker.dispose);
  const settings = config(keys, mode);
  const runtime = localRuntime(
    worker.dir,
    readFileSync(join(worker.dir, settings.main), "utf8"),
    settings.vars,
  );
  onTestFinished(() => runtime.dispose());
  const { origin } = await runtime.ready;
  return rehearsal(origin, keys);
}

it("only connects to the dedicated Worker or a numeric loopback rehearsal", () => {
  for (const url of [
    "https://web.test.workers.dev",
    "http://zeros-relay-staging.test.workers.dev",
    "https://zeros-relay-staging.test.workers.dev/path",
    "https://zeros-relay-staging.test.workers.dev.evil.com",
    "https://u@zeros-relay-staging.test.workers.dev",
    "http://localhost:8080",
  ]) {
    expect(() => stagingTarget(url)).toThrow();
  }
});

it("refuses unsigned requests, cross-run signatures, substitutions and out-of-range slots", async () => {
  const keys = provision();
  const run = await testStage(keys);
  const url = run.origin + "/reserve";
  const request = (headers: Record<string, string>) =>
    fetch(url, { method: "POST", headers });
  expect((await request({})).status).toBe(401);
  expect(
    (await request(rehearsal(run.origin, provision()).headers("/reserve", "0")))
      .status,
  ).toBe(401);
  expect(
    (await request({ ...run.headers("/reserve", "0"), "x-slot-number": "1" }))
      .status,
  ).toBe(401);
  expect((await request(run.headers("/reserve", "100"))).status).toBe(400);
  expect((await request(run.headers("/remove", "0"))).status).toBe(401);
}, 30000);

it("issues and deletes synthetic rooms, stopping new reservations before pausing traffic", async () => {
  const keys = provision();
  const run = await testStage(keys);
  const room = await run.reserve(99);
  expect((await room.register()).status).toBe(201);
  expect((await run.post("/freeze")).status).toBe(204);
  await expect(run.reserve(0)).rejects.toThrow("503");
  expect((await run.post("/pause")).status).toBe(204);
  expect((await room.remove()).status).toBe(204);
}, 30000);

it.skipIf(process.env.ZEROS_REHEARSE_RELAY !== "1")(
  "rehearses the full bounded run on loopback",
  async () => {
    const { exercise } = await import("./staging-traffic");
    const keys = provision();
    const stage = await startStage(keys);
    onTestFinished(stage.close);
    const report = await exercise(rehearsal(stage.origin, keys));
    expect(report).toMatchObject({
      rooms: 100,
      removed: 100,
      deliveries: 220,
      credits: 220,
    });
    console.info(report);
  },
  180_000,
);

it("checks only the named Worker and refuses any other endpoint or traffic source", async () => {
  const { runStage } = await import("./staging-deploy");
  const env = {
    RELAY_STAGING_ACCOUNT_ID: "0".repeat(32),
    RELAY_STAGING_API_TOKEN: "placeholder",
  };
  const name = "zeros-relay-staging";
  const worker = {
    name,
    subdomain: { enabled: true, url: `https://${name}.test.workers.dev` },
    references: { domains: [] as string[] },
  };
  const paths = new Map<string, unknown>([
    [`workers/${name}`, worker],
    [`scripts/${name}/settings`, { bindings: [] }],
    [`scripts/${name}/routes`, []],
    [`scripts/${name}/schedules`, { schedules: [] }],
  ]);
  const get = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const path = String(url).split("/workers/").slice(1).join("/workers/");
    if (!paths.has(path)) return new Response(null, { status: 403 });
    return Response.json({ success: true, result: paths.get(path) });
  });
  onTestFinished(() => get.mockRestore());
  const check = () => runStage("--preflight", env);
  await expect(check()).resolves.toEqual({ ready: true });
  expect(get).toHaveBeenCalledTimes(paths.size);
  for (const url of [
    "http://127.0.0.1:8000",
    "https://other.test.workers.dev",
    "",
  ]) {
    const original = worker.subdomain.url;
    worker.subdomain.url = url;
    await expect(check()).rejects.toThrow();
    worker.subdomain.url = original;
  }
  for (const [key, bad] of [
    [
      `workers/${name}`,
      { ...worker, references: { domains: ["test.invalid"] } },
    ],
    [`scripts/${name}/routes`, [{}]],
    [`scripts/${name}/schedules`, { schedules: [{}] }],
  ] as const) {
    const original = paths.get(key);
    paths.set(key, bad);
    await expect(check()).rejects.toThrow();
    paths.set(key, original);
  }
});

it("keeps credentials out of the deployment package and refuses shared targets", async () => {
  const { checkTarget, credentials, runStage } =
    await import("./staging-deploy");
  const keys = provision();
  const settings = config(keys, true);
  expect(settings.name).toBe("zeros-relay-staging");
  expect(settings.observability.enabled).toBe(false);
  expect(settings.preview_urls).toBe(false);
  expect(settings.durable_objects.code_update_strategy.mode).toBe("immediate");
  for (const pair of [keys.issuer, keys.operator]) {
    expect(
      JSON.stringify(settings).includes(
        Buffer.from(pair.secretKey).toString("base64url"),
      ),
    ).toBe(false);
  }
  expect(config(keys, false).vars.ENABLED).toBe("0");
  expect(() => credentials({ CLOUDFLARE_API_TOKEN: "placeholder" })).toThrow();
  await expect(runStage("--live", {})).rejects.toThrow(
    "missing staging access",
  );
  expect(() => checkTarget({ bindings: [] })).not.toThrow();
  expect(() => checkTarget({ bindings: [], tail_consumers: [{}] })).toThrow();
  expect(() =>
    checkTarget({ bindings: [{ name: "DATA", type: "kv_namespace" }] }),
  ).toThrow();
  const bindings = Object.entries(settings.vars).map(([name, text]) => ({
    name,
    type: "plain_text",
    text,
  }));
  expect(() => checkTarget({ bindings })).toThrow();
  bindings.find((b) => b.name === "ENABLED")!.text = "0";
  expect(() => checkTarget({ bindings })).not.toThrow();
});

it("reserves cleanup capacity and stops before the approved run budget", async () => {
  const { checkBudget } = await import("./staging-run");
  expect(() => checkBudget(2000, 10000, 32 * 1024 * 1024)).not.toThrow();
  expect(() => checkBudget(2001, 0, 0)).toThrow();
  expect(() => checkBudget(0, 10001, 0)).toThrow();
  expect(() => checkBudget(0, 0, 32 * 1024 * 1024 + 1)).toThrow();
  expect(() => checkBudget(2000, 10000, 1000, 5)).toThrow();
});

it("requires fresh duration headroom for the whole fleet before any live deployment", async () => {
  const { checkDurationHeadroom, runStage } = await import("./staging-deploy");
  const now = Date.now();
  const env = {
    RELAY_STAGING_ACCOUNT_ID: "0".repeat(32),
    RELAY_STAGING_API_TOKEN: "placeholder",
    RELAY_STAGING_REMAINING_GBS: "32000",
    RELAY_STAGING_MEASURED_AT: new Date(now).toISOString(),
  };
  expect(() => checkDurationHeadroom(env, now)).not.toThrow();
  expect(() => checkDurationHeadroom(env, now + 301000)).toThrow();
  expect(() => checkDurationHeadroom(env, now - 1000)).toThrow();
  for (const remaining of [undefined, "0", "15552", "Infinity", "NaN"]) {
    await expect(
      runStage("--live", { ...env, RELAY_STAGING_REMAINING_GBS: remaining }),
    ).rejects.toThrow("duration headroom");
  }
});

it("keeps a Free run and its reserve within the daily limit without configuring paid CPU", async () => {
  const { checkDurationHeadroom } = await import("./staging-deploy");
  const now = Date.now();
  const env = {
    RELAY_STAGING_PLAN: "free",
    RELAY_STAGING_MEASURED_AT: new Date(now).toISOString(),
    RELAY_STAGING_REMAINING_GBS: "12500",
  };
  expect(() => checkDurationHeadroom(env, now)).not.toThrow();
  for (const remaining of ["12441", "13001"]) {
    expect(() =>
      checkDurationHeadroom(
        { ...env, RELAY_STAGING_REMAINING_GBS: remaining },
        now,
      ),
    ).toThrow();
  }
  expect(() =>
    checkDurationHeadroom({ ...env, RELAY_STAGING_PLAN: undefined }, now),
  ).toThrow();
  const keys = provision("free");
  expect(keys.until).toBeLessThanOrEqual(Date.now() + 360000);
  for (const mode of [true, "drain", false] as const) {
    const settings = config(keys, mode);
    expect(settings).not.toHaveProperty("limits");
    expect(settings.vars.RUN_UNTIL).toBe(String(keys.until));
  }
  expect(config(provision(), true).limits?.cpu_ms).toBe(100);
});

it("leaves only cleanup and counters available during immediate drain", async () => {
  const keys = provision();
  const run = await testStage(keys, "drain");
  expect((await run.post("/ready", "", "1")).status).toBe(409);
  expect((await run.post("/reserve", "0")).status).toBe(503);
  expect((await run.post("/register")).status).toBe(503);
  expect(
    (await run.post("/remove", "0", "AAAAAAAAAAAAAAAAAAAAAA")).status,
  ).toBe(409);
  expect(
    (await run.post("/counters", "0", "AAAAAAAAAAAAAAAAAAAAAA")).status,
  ).toBe(404);
});

it.each(["publish", "exercise", "drain", "cleanup"])(
  "disables staging after a failure at %s",
  async (failure) => {
    const { withDeployment } = await import("./staging-deploy");
    const modes: (boolean | "drain")[] = [];
    const stop = (stage: string) => {
      if (failure === stage) throw new Error(stage);
    };
    await expect(
      withDeployment(
        async (mode) => {
          modes.push(mode);
          if (mode === true) stop("publish");
          if (mode === "drain") stop("drain");
        },
        async (drain) => {
          stop("exercise");
          await drain();
          stop("cleanup");
        },
      ),
    ).rejects.toThrow(failure);
    expect(modes).toEqual(
      failure === "publish" || failure === "exercise"
        ? [true, false]
        : [true, "drain", false],
    );
  },
);

it("waits for stable live routing before reservations without retrying mutations", async () => {
  const run = rehearsal(
    "https://zeros-relay-staging.test.workers.dev",
    provision(),
  );
  // One stale connection must invalidate the whole second round.
  const statuses = [...Array(11).fill(204), 503, ...Array(18).fill(204), 503];
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    requests.push(new URL(url).pathname);
    return new Response(null, { status: statuses.shift() });
  });
  try {
    await run.ready("1");
    await expect(run.reserve(0)).rejects.toThrow("reservation refused 503");
    expect(requests).toEqual([...Array(30).fill("/ready"), "/reserve"]);
  } finally {
    vi.unstubAllGlobals();
  }
}, 15000);

it("stops idle sockets only after a signed pause and only for the current slot", async () => {
  const { WebSocket } = await import("ws");
  const { randomBytes } = await import("node:crypto");
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const { encode } = await import("../src/ticket");
  const run = await testStage(provision());
  const slot = await run.reserve(0);
  expect((await slot.register()).status).toBe(201);
  const at = Date.now();
  const nonce = encode(randomBytes(16));
  const body = new TextEncoder().encode(
    ["zeros.relay.v1/host", "staging", slot.roomId, slot.slot, nonce, at].join(
      "\0",
    ),
  );
  const proof = {
    roomId: slot.roomId,
    slot: slot.slot,
    at,
    nonce,
    signature: encode(ed25519.sign(body, slot.pair.secretKey)),
  };
  const socket = new WebSocket(run.origin.replace(/^http/, "ws") + "/host", {
    headers: run.headers("/host", "", "", {
      authorization:
        "Bearer " + Buffer.from(JSON.stringify(proof)).toString("base64url"),
    }),
  });
  try {
    const [ready] = await once(socket, "message");
    expect(JSON.parse(String(ready)).kind).toBe("ready");
    const stop = () => run.post("/close", "0", slot.slot);
    expect((await stop()).status).toBe(409);
    expect((await run.post("/freeze")).status).toBe(204);
    expect((await stop()).status).toBe(409);
    expect((await run.post("/pause")).status).toBe(204);
    expect(
      (await run.post("/close", "0", encode(randomBytes(16)))).status,
    ).toBe(409);
    expect(socket.readyState).toBe(WebSocket.OPEN);
    const closed = once(socket, "close");
    expect((await stop()).status).toBe(204);
    expect((await closed)[0]).toBe(4000);
    expect((await stop()).status).toBe(204);
    expect(await slot.counters()).toMatchObject({ unsettled: false });
  } finally {
    socket.terminate();
    await slot.remove();
  }
}, 15000);

it("retries a transient cleanup failure only with the original slot", async () => {
  const run = await testStage(provision());
  const old = await run.reserve(1);
  expect((await old.register()).status).toBe(201);
  const real = globalThis.fetch;
  const seen: Array<string | null> = [];
  const spy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (url, init) => {
      if (String(url).endsWith("/remove")) {
        seen.push(new Headers(init?.headers).get("x-argument"));
        if (seen.length === 1) return new Response(null, { status: 503 });
      }
      return real(url, init);
    });
  onTestFinished(() => spy.mockRestore());
  expect((await old.remove()).status).toBe(204);
  expect(seen).toEqual([old.slot, old.slot]);
  const replacement = await run.reserve(1);
  expect((await replacement.register()).status).toBe(201);
  expect((await old.remove()).status).toBe(409);
  expect(seen.length).toBe(3);
  expect((await replacement.remove()).status).toBe(204);
});

it("charges deployment and slow slot closure against one drain deadline", async () => {
  const { closeSlots } = await import("./staging-traffic");
  const now = vi.spyOn(performance, "now").mockReturnValue(59000);
  try {
    const peers = [{ ended: Promise.resolve(59500) }];
    const close = vi.fn(async () => new Response(null, { status: 204 }));
    await expect(closeSlots(0, [{ close }], peers)).resolves.toBe(59500);
    close.mockImplementationOnce(async () => {
      now.mockReturnValue(60001);
      return new Response(null, { status: 204 });
    });
    await expect(closeSlots(0, [{ close }], peers)).rejects.toThrow("drain");
    await expect(closeSlots(0, [{ close }], peers)).rejects.toThrow("drain");
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    now.mockRestore();
  }
});

it("keeps the two Mac signers separate from each other and from the operator", async () => {
  const runKeys = provision();
  const host = provision().issuer;
  const controller = provision().issuer;
  const { encode } = await import("../src/ticket");
  const keys = {
    ...runKeys,
    participants: {
      host: encode(host.publicKey),
      controller: encode(controller.publicKey),
    },
  };
  const run = await testStage(keys);
  const probe = (operator: typeof host, path: string) =>
    rehearsal(run.origin, { ...keys, operator }).post(path, "0");
  for (const key of [host, controller]) {
    for (const route of [
      "/ready",
      "/freeze",
      "/pause",
      "/close",
      "/counters",
      "/reserve",
      "/remove",
    ]) {
      expect((await probe(key, route)).status).toBe(401);
    }
  }
  expect((await probe(controller, "/host")).status).toBe(401);
  expect((await probe(host, "/stream")).status).toBe(401);
  expect((await probe(host, "/certificate")).status).toBe(401);
  expect((await probe(controller, "/register")).status).toBe(401);
  expect((await run.post("/reserve", "1")).status).toBe(400);
  const slot = await run.reserve(0);
  expect((await slot.register()).status).toBe(401);
  expect((await slot.remove()).status).toBe(204);
  expect(() =>
    config(
      {
        ...keys,
        participants: {
          ...keys.participants,
          host: encode(keys.operator.publicKey),
        },
      },
      true,
    ),
  ).toThrow();
});

it("serves a preview's issuer keys on the ordinary entry only within a run window", async () => {
  const { randomBytes } = await import("node:crypto");
  const { ed25519 } = await import("@noble/curves/ed25519.js");
  const { encode, registrationMessage } = await import("../src/ticket");
  const { relayIssuer } = await import("../../control-plane/src/remote-hosts/relay-issuer");
  const { accountBundle, accountConfig } = await import("./staging-worker");
  const { accountReady, checkTarget } = await import("./staging-deploy");
  const service = relayIssuer(randomBytes(32), "staging");
  const run = { plan: "free" as const, issuer: service.publicKeys, until: Date.now() + 120_000 };
  const settings = accountConfig(run, true);
  expect(settings.vars).toEqual({
    ENVIRONMENT: "staging", ENABLED: "1", RUN_UNTIL: String(run.until),
    TICKET_PUBLIC_KEY: service.publicKeys.ticket, ISSUER_KEY: service.publicKeys.request,
  });
  expect(settings).not.toHaveProperty("limits");
  for (const issuer of [{ ...service.publicKeys, request: service.publicKeys.ticket }, { ...service.publicKeys, request: "x" }])
    expect(() => accountConfig({ ...run, issuer }, true)).toThrow("independent issuer keys required");
  const bindings = (enabled: boolean) => Object.entries(accountConfig(run, enabled).vars)
    .map(([name, text]) => ({ name, type: "plain_text", text }));
  expect(() => checkTarget({ bindings: bindings(true) })).toThrow("worker occupied");
  expect(() => checkTarget({ bindings: bindings(false) })).not.toThrow();

  const worker = await accountBundle(run);
  onTestFinished(worker.dispose);
  const code = readFileSync(join(worker.dir, settings.main), "utf8");
  const serve = async (vars: Record<string, string>) => {
    const runtime = localRuntime(worker.dir, code, vars);
    onTestFinished(() => runtime.dispose());
    return (await runtime.ready).origin;
  };
  const origin = await serve(settings.vars);
  await accountReady(origin);
  const post = (at: string, path: string, signed: { body: string; proof: string }) => fetch(at + path, {
    method: "POST", body: signed.body, headers: { "Content-Type": "application/json", "X-Zeros-Issuer-Proof": signed.proof } });
  const owner = service.owner("account");
  const attempt = async (at: string) => {
    const pair = ed25519.keygen(), roomId = encode(randomBytes(16)), roomKey = encode(pair.publicKey);
    const reply = await (await post(at, "/issuer/reserve", service.request("reserve", owner, roomId, roomKey))).json() as {
      status: string; reservation: Parameters<typeof service.ticket>[1] & { slot: string } };
    expect(reply.status).toBe("issued");
    const ticket = service.ticket(owner, reply.reservation);
    const registered = await fetch(at + "/register", { method: "POST", headers: { Authorization: "Bearer " + ticket,
      "X-Zeros-Room-Proof": encode(ed25519.sign(registrationMessage(ticket), pair.secretKey)) } });
    await registered.body?.cancel();
    return { status: registered.status, removal: service.request("remove", owner, roomId, reply.reservation.slot) };
  };
  const room = await attempt(origin);
  expect(room.status).toBe(201);
  expect((await post(origin, "/issuer/remove", room.removal)).status).toBe(204);

  // A staging room cannot outlive the 15-minute window, whatever the deployment says.
  const later = await attempt(await serve({ ...settings.vars, RUN_UNTIL: String(Date.now() + 20 * 60_000) }));
  expect(later.status).toBe(503);
  const disabled = await fetch(await serve(accountConfig(run, false).vars) + "/issuer/reserve", {
    method: "POST", body: "{}", headers: { "Content-Type": "application/json" } });
  expect(disabled.status).toBe(503);
}, 120_000);
