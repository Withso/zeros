import { ed25519 } from "@noble/curves/ed25519.js";
import { it, expect, vi } from "vitest";
import { createAccountIssuer } from "../src/host-account";
import { encode, registrationMessage } from "../src/ticket";
import { id, issuer, key, mf, ownerRooms, register, start } from "./harness";

function setup() {
  let session = {
    kind: "host" as "host" | "controller",
    account: id(),
    session: id(),
    enabled: true,
    expiresAt: Date.now() + 60_000,
  };
  const derive = crypto.getRandomValues(new Uint8Array(32));
  const sign = vi.fn((message: Uint8Array) =>
    ed25519.sign(message, issuer.secretKey),
  );
  const reserve = vi.fn(
    async (owner: string, roomId: string, roomKey: string) =>
      (await ownerRooms(owner)).reserve(owner, roomId, roomKey),
  );
  const service = (environment: "production" | "dev") =>
    createAccountIssuer({
      environment,
      secret: derive,
      current: () => session,
      sign,
      reserve,
    });
  return {
    service,
    sign,
    reserve,
    session,
    change: (next: typeof session) => {
      session = next;
    },
  };
}

it("uses one opaque quota owner per account and environment across logins", async () => {
  const { service, session, reserve } = setup();
  const dev = await service("dev");
  const production = await service("production");
  expect((await dev(id(), key())).status).toBe("issued");
  session.session = id();
  await dev(id(), key());
  await production(id(), key());
  const owners = reserve.mock.calls.map((call) => call[0]);
  expect(owners[0]).toBe(owners[1]);
  expect(owners[0]).not.toBe(owners[2]);
  expect(owners.join("")).not.toContain(session.account);
  expect(owners.join("")).not.toContain(session.session);
  for (let n = 3; n <= 200; n++) expect((await dev(id(), key())).status).toBe("issued");
  expect((await dev(id(), key())).status).toBe("room-limit");
  session.account = id();
  expect((await dev(id(), key())).status).toBe("issued");
  expect(reserve.mock.calls.at(-1)![0]).not.toBe(owners[0]);
});

it("refuses a controller, a disabled host and a session lost during reservation", async () => {
  const { service, session, sign, reserve, change } = setup();
  const issue = await service("dev");
  session.kind = "controller";
  expect((await issue(id(), key())).status).toBe("unauthorized");
  session.kind = "host";
  session.enabled = false;
  expect((await issue(id(), key())).status).toBe("unauthorized");
  session.enabled = true;
  session.expiresAt = Date.now();
  expect((await issue(id(), key())).status).toBe("unauthorized");
  session.expiresAt = Date.now() + 60_000;
  expect((await issue(id(), "invalid")).status).toBe("invalid");
  expect(reserve).not.toHaveBeenCalled();
  reserve.mockImplementationOnce(async (owner, roomId, roomKey) => {
    const result = await (
      await ownerRooms(owner)
    ).reserve(owner, roomId, roomKey);
    change({ ...session, account: id() });
    return result;
  });
  expect((await issue(id(), key())).status).toBe("unauthorized");
  expect(sign).not.toHaveBeenCalled();
});

it("opens a fresh production directory where its deployment is on, and closes it for an operator or an empty budget", async () => {
  await mf.dispose();
  await start("0", "production");
  const issue = await setup().service("production");
  const pair = ed25519.keygen();
  const result = await issue(id(), encode(pair.publicKey));
  if (result.status !== "issued") throw new Error("No ticket");
  const headers = {
    Authorization: "Bearer " + result.ticket,
    "X-Zeros-Room-Proof": encode(
      ed25519.sign(registrationMessage(result.ticket), pair.secretKey),
    ),
  };
  const policy = async () => {
    const ns = await mf.getDurableObjectNamespace("DIRECTORY");
    return ns.get(ns.idFromName("production")) as unknown as {
      setEnabled(state: boolean): Promise<void>;
      setBudgetAvailable(state: boolean): Promise<void>;
    };
  };
  expect(await register(headers)).toBe(503);
  await mf.dispose();
  await start("1", "production");
  expect(await register(headers)).toBe(201);
  const admin = await policy();
  await admin.setEnabled(false);
  expect(await register(headers)).toBe(503);
  await admin.setEnabled(true);
  await admin.setBudgetAvailable(false);
  expect(await register(headers)).toBe(503);
  await admin.setBudgetAvailable(true);
  expect(await register(headers)).toBe(204);
});
