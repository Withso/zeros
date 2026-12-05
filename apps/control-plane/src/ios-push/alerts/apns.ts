import { sign } from "node:crypto";
import { connect, constants, sensitiveHeaders, type ClientHttp2Session } from "node:http2";
import type { IosPushInstallation } from "../contract.js";
import type { IosApnsConfig } from "./config.js";
import { alertNotification, IOS_ALERT_LIFETIME_SECONDS, type IosTurnAlert } from "./payload.js";

type Environment = IosPushInstallation["apnsEnvironment"];
const hosts = { sandbox: "https://api.sandbox.push.apple.com", production: "https://api.push.apple.com" } as const;
const knownReasons = ["BadCollapseId", "BadDeviceToken", "BadExpirationDate", "BadMessageId", "BadPriority", "BadTopic", "BadPushType",
  "DeviceTokenNotForTopic", "DuplicateHeaders", "IdleTimeout", "InvalidPushType", "MissingDeviceToken", "MissingTopic", "PayloadEmpty", "TopicDisallowed",
  "BadCertificate", "BadCertificateEnvironment", "ExpiredProviderToken", "Forbidden", "InvalidProviderToken", "MissingProviderToken", "UnrelatedKeyIdInToken",
  "BadPath", "MethodNotAllowed", "Unregistered", "PayloadTooLarge", "TooManyProviderTokenUpdates", "TooManyRequests", "InternalServerError", "ServiceUnavailable", "Shutdown"] as const;
export type ApnsResult = typeof knownReasons[number] | "sent" | "Gone" | "Other" | "Transport";
const reasons = new Map<string, ApnsResult>(knownReasons.map(reason => [reason, reason]));

export class ApnsAuthorization {
  private cached?: { issuedAt: number; value: string };
  constructor(private readonly config: IosApnsConfig) {}

  at(now: number): string {
    const issuedAt = Math.floor(now / 1000);
    if (this.cached && issuedAt >= this.cached.issuedAt && issuedAt - this.cached.issuedAt < 50 * 60) return this.cached.value;
    const encoded = (data: object) => Buffer.from(JSON.stringify(data)).toString("base64url");
    const claims = encoded({ alg: "ES256", kid: this.config.keyId }) + "." + encoded({ iss: this.config.teamId, iat: issuedAt });
    const signature = sign("sha256", Buffer.from(claims), { key: this.config.privateKey, dsaEncoding: "ieee-p1363" });
    const value = claims + "." + signature.toString("base64url");
    this.cached = { issuedAt, value };
    return value;
  }
}

function outcome(status: number, body: string): ApnsResult {
  if (status === 200) return "sent";
  let reason: ApnsResult = "Other";
  try { reason = reasons.get(JSON.parse(body)?.reason) ?? "Other"; } catch { /* Only allowlisted reasons leave this transport. */ }
  return status === 410 && reason !== "Unregistered" && reason !== "BadDeviceToken" ? "Gone" : reason;
}

export class IosApnsSender {
  private readonly sessions = new Map<Environment, ClientHttp2Session>();
  private closed = false;
  constructor(private readonly authorization: ApnsAuthorization,
    private readonly dial: (origin: string) => ClientHttp2Session = connect, private readonly idleMs = 30_000) {}

  private session(environment: Environment): ClientHttp2Session {
    const previous = this.sessions.get(environment);
    if (previous && !previous.destroyed && !previous.closed) return previous;
    const session = this.dial(hosts[environment]);
    this.sessions.set(environment, session);
    const forget = () => { if (this.sessions.get(environment) === session) this.sessions.delete(environment); };
    session.on("error", () => { forget(); session.destroy(); });
    session.once("goaway", () => { forget(); session.close(); });
    session.once("close", forget);
    session.setTimeout(this.idleMs, () => { forget(); session.close(); });
    return session;
  }

  async send(environment: Environment, topic: IosPushInstallation["bundleId"], device: Buffer, event: IosTurnAlert): Promise<ApnsResult> {
    if (this.closed) return "Transport";
    const notification = alertNotification(event), body = JSON.stringify(notification.body);
    if (Buffer.byteLength(body) > 4096) return "PayloadTooLarge";
    try {
      const request = this.session(environment).request({ ":method": "POST", ":path": "/3/device/" + device.toString("hex"),
        authorization: "bearer " + this.authorization.at(Date.now()), "apns-topic": topic, "apns-push-type": "alert", "apns-priority": "10",
        "apns-expiration": String(Math.floor(event.occurredAt / 1000) + IOS_ALERT_LIFETIME_SECONDS), "apns-collapse-id": notification.collapseId,
        "content-type": "application/json", [sensitiveHeaders]: [":path", "authorization"],
      });
      return await new Promise<ApnsResult>(resolve => {
        let status = 0, response = "";
        request.once("response", headers => { status = Number(headers[":status"]); });
        request.setEncoding("utf8");
        request.on("data", (chunk: string) => { if (response.length < 1024) response += chunk.slice(0, 1024 - response.length); });
        request.once("end", () => resolve(status ? outcome(status, response) : "Transport"));
        request.on("error", () => resolve("Transport"));
        request.once("close", () => resolve("Transport"));
        request.setTimeout(10_000, () => { resolve("Transport"); request.close(constants.NGHTTP2_CANCEL); });
        request.end(body);
      });
    } catch { return "Transport"; }
  }

  close(): void {
    this.closed = true;
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }
}
