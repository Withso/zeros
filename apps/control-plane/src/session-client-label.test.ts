import { expect, it } from "vitest";
import { normalizeWorkOSManagementEvent } from "./workos-sync-events.js";

it.each([
  [
    "Mozilla/5.0 (Windows NT 10.0) Chrome/90.0 Safari/537.36 Edg/90.0",
    "Edge on Windows",
  ],
  [
    "Mozilla/5.0 (iPhone; CPU iPhone OS like Mac OS X) FxiOS/127.0",
    "Firefox on iOS",
  ],
  [
    "Mozilla/5.0 (Linux; Android 15) Chrome/123.0 Safari/537.36",
    "Chrome on Android",
  ],
  [
    "Mozilla/5.0 (iPad; CPU OS like Mac OS X) Version/18.0 Mobile Safari/604.1",
    "Safari on iPadOS",
  ],
  ["unknown-client/1.0", null],
  ["X".repeat(4100), null],
  [null, null],
])(
  "keeps only recognized client families in the sign-in event (%#)",
  (agent, expected) => {
    const at = new Date().toISOString();
    const event = {
      id: "event",
      event: "session.created",
      createdAt: at,
      data: {
        id: "device",
        userId: "user",
        updatedAt: at,
        userAgent: agent,
        clientLabel: "untrusted",
        ipAddress: "192.0.2.1",
        location: "untrusted",
      },
    };
    const base = { id: "device", userId: "user", updatedAt: at };
    expect(normalizeWorkOSManagementEvent(event)?.data).toEqual(
      expected ? { ...base, clientLabel: expected } : base,
    );
    expect(
      normalizeWorkOSManagementEvent({ ...event, event: "session.revoked" })
        ?.data,
    ).toEqual(base);
  },
);
