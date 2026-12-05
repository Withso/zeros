import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { connect, createServer } from "node:http2";
import { once } from "node:events";
import { expect, it, vi } from "vitest";
import { loadConfig } from "../../config.js";
import { workosTestEnv } from "../../test-workos-env.js";

const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const pem = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const settings = { IOS_APNS_KEY_ID: randomBytes(5).toString("hex").toUpperCase(),
  IOS_APNS_TEAM_ID: randomBytes(5).toString("hex").toUpperCase(), IOS_APNS_PRIVATE_KEY: pem };
const options = { ...workosTestEnv(), DATABASE_URL: "postgres://fixture@127.0.0.1:5432/test", AUTH_AUDIENCE: "https://api.example.test", RAILWAY_ENVIRONMENT_NAME: "alpha", AUTH_IOS_CLIENT_ID: "client_phone" };
const event = { workspaceId: "00000000-0000-4000-8000-000000000001", chatId: "chat-example", userMessageId: "prompt-example",
  kind: "turn_finished" as const, state: "completed" as const, occurredAt: 1_800_000_000_000 };

it("enables alert signing only for configured iOS and imports both PEM newline formats at boot", () => {
  expect(loadConfig(options).iosApns === null).toBe(true);
  for (const privateKey of [pem, pem.replaceAll("\n", "\\n")]) {
    const configured = loadConfig({ ...options, ...settings, IOS_APNS_PRIVATE_KEY: privateKey }).iosApns;
    expect(configured?.privateKey.asymmetricKeyType).toBe("ec");
  }
  expect(loadConfig({ ...options, ...settings, AUTH_IOS_CLIENT_ID: "" }).iosApns === null).toBe(true);
});

it("rejects partial credentials or invalid signing material using only setting names", () => {
  for (const value of ["unusable-private-test-sentinel", generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString()]) {
    expect(() => loadConfig({ ...options, ...settings, IOS_APNS_PRIVATE_KEY: value })).toThrow(/^Invalid environment: IOS_APNS_PRIVATE_KEY$/);
  }
  expect(() => loadConfig({ ...options, IOS_APNS_KEY_ID: settings.IOS_APNS_KEY_ID })).toThrow(/^Invalid environment: IOS_APNS_TEAM_ID$/);
  expect(() => loadConfig({ ...options, ...settings, IOS_APNS_KEY_ID: "invalid" })).toThrow(/^Invalid environment: IOS_APNS_KEY_ID$/);
});

it("signs on use and reuses a verifiable provider signature across sends until renewal", async () => {
  const { ApnsAuthorization } = await import("./apns.js");
  const auth = new ApnsAuthorization({ keyId: settings.IOS_APNS_KEY_ID, teamId: settings.IOS_APNS_TEAM_ID, privateKey: keys.privateKey });
  const start = event.occurredAt;
  const first = auth.at(start), [header, payload, signature] = first.split(".");
  const protectedHeader = JSON.parse(Buffer.from(header!, "base64url").toString());
  const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
  expect(protectedHeader.alg === "ES256" && protectedHeader.kid === settings.IOS_APNS_KEY_ID).toBe(true);
  expect(claims.iss === settings.IOS_APNS_TEAM_ID && claims.iat === start / 1000).toBe(true);
  expect(verify("sha256", Buffer.from(header + "." + payload), { key: keys.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"))).toBe(true);
  expect(auth.at(start + 25 * 60_000) === first).toBe(true);
  expect(auth.at(start + 60 * 60_000) === first).toBe(false);
});

it("builds the four localized alerts from identifiers and state fields only", async () => {
  const { alertNotification } = await import("./payload.js");
  const collapses = new Set<string>();
  for (const [kind, state] of [["turn_finished", "completed"], ["needs_input", "waiting"], ["turn_failed", "failed"], ["workspace_start_failed", "start_failed"]] as const) {
    const input = { ...event, kind, state, title: "private title", text: "private text", userId: "private person" };
    const result = alertNotification(input);
    expect(result.body).toEqual({ aps: { alert: { "loc-key": kind }, "thread-id": event.chatId }, workspaceId: event.workspaceId,
      chatId: event.chatId, userMessageId: event.userMessageId, kind, state, occurredAt: event.occurredAt });
    expect(Buffer.byteLength(result.collapseId)).toBeLessThanOrEqual(64);
    expect(alertNotification({ ...input, userMessageId: "another" }).collapseId).toBe(result.collapseId);
    collapses.add(result.collapseId);
  }
  expect(collapses.size).toBe(4);
});

it("opens HTTP/2 lazily by stored environment, closes idle connections and classifies terminal rejections", async () => {
  const { IosApnsSender, ApnsAuthorization } = await import("./apns.js");
  const server = createServer();
  let status = 200, reason = "";
  const safeRequests: boolean[] = [];
  const fakeDevice = randomBytes(32);
  server.on("stream", (stream, headers) => {
    let body = ""; stream.setEncoding("utf8"); stream.on("data", piece => { body += piece; });
    stream.on("end", () => {
      safeRequests.push(headers[":path"] === "/3/device/" + fakeDevice.toString("hex") && String(headers.authorization).startsWith("bearer ")
        && headers[":method"] === "POST" && headers["apns-topic"] === "build.zeros.ios.alpha" && headers["apns-push-type"] === "alert"
        && headers["apns-priority"] === "10" && headers["apns-expiration"] === "1800000600" && headers["content-type"] === "application/json"
        && typeof headers["apns-collapse-id"] === "string" && JSON.parse(body).kind === event.kind);
      stream.respond({ ":status": status }); stream.end(reason ? JSON.stringify({ reason }) : "");
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Test server unavailable");
  const closed: Promise<unknown>[] = [];
  const dial = vi.fn((_origin: string) => {
    const session = connect("http://127.0.0.1:" + address.port);
    closed.push(once(session, "close"));
    return session;
  });
  const sender = new IosApnsSender(new ApnsAuthorization({ keyId: settings.IOS_APNS_KEY_ID, teamId: settings.IOS_APNS_TEAM_ID, privateKey: keys.privateKey }), dial, 300);
  try {
    expect(dial).not.toHaveBeenCalled();
    const send = (environment: "sandbox" | "production") => sender.send(environment, "build.zeros.ios.alpha", fakeDevice, event);
    expect(await send("production")).toBe("sent");
    for (const [code, name, outcome] of [[400, "BadDeviceToken", "BadDeviceToken"], [410, "Unregistered", "Unregistered"], [410, "unrecognized", "Gone"], [500, "private diagnostic", "Other"]] as const) {
      status = code; reason = name; expect(await send("sandbox")).toBe(outcome);
    }
    expect(dial.mock.calls.map(c => c[0])).toEqual(["https://api.push.apple.com", "https://api.sandbox.push.apple.com"]);
    expect(safeRequests.every(Boolean)).toBe(true);
    await Promise.all(closed);
    status = 200; reason = ""; expect(await send("sandbox")).toBe("sent");
    expect(dial).toHaveBeenCalledTimes(3);
  } finally { sender.close(); server.close(); await once(server, "close"); }
});
