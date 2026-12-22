import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { RemoteScriptLogSchema } from "@zeros/protocol/remote-scripts";
import { CredentialTripwire } from "../credential-tripwire";
import { ScriptLog } from "../script-log";

it("counts sanitized bytes, holds split credentials and never returns a partial code point", () => {
  const detector = new CredentialTripwire(() => {});
  const secret = randomUUID();
  detector.add("fixture", secret);
  const log = new ScriptLog(randomUUID(), detector);
  log.push("password=short");
  expect(log.page(0)?.log).toBe("");
  log.push("er\n" + "雪".repeat(6000) + "\n");
  log.push(secret.slice(0, 15));
  expect(log.page(0)?.log).not.toContain(secret.slice(0, 15));
  log.push(secret.slice(15) + "\n");
  log.finish();
  const first = RemoteScriptLogSchema.parse(log.page(0));
  expect(first.more).toBe(true);
  expect(first.log.startsWith("password=[redacted]\n")).toBe(true);
  expect(log.page(first.nextCursor - 1)).toBeNull();
  const last = RemoteScriptLogSchema.parse(log.page(first.nextCursor));
  expect(first.log + last.log).toBe("password=[redacted]\n" + "雪".repeat(6000) + "\n[redacted]\n");
  expect(log.page(last.nextCursor + 1)).toBeNull();
});

it("bounds both pending and retained output and advances an evicted cursor", () => {
  const log = new ScriptLog(randomUUID(), new CredentialTripwire(() => {}));
  log.push("x".repeat(600000));
  log.push("\n" + ("ok\n".repeat(120000)));
  log.finish();
  expect(log.page(0)).toMatchObject({ cursor: expect.any(Number), truncated: true, more: true });
  expect(log.page(0)!.cursor).toBeGreaterThan(0);
});
