import { describe, expect, it } from "vitest";
import { applyUpdate } from "../agent-messages";
import type { SessionNotification } from "../agent-events";
import {
  isOlderCliVersion,
  parseCliVersion,
  parseProviderBinaryOverride,
  providerBinaryMayExplain,
} from "../provider-notice-policy";

describe("provider binary override", () => {
  it("parses the first full version from --version output", () => {
    expect(parseCliVersion("1.0.10 (Claude Code)\n")).toBe("1.0.10");
    expect(parseCliVersion("codex-cli 0.172.0-alpha.3")).toBe("0.172.0-alpha.3");
    expect(parseCliVersion("claude version unknown")).toBeNull();
    expect(parseCliVersion("2.1")).toBeNull();
  });

  it("compares by major.minor.patch with pre-releases first", () => {
    expect(isOlderCliVersion("1.0.10", "1.0.40")).toBe(true);
    expect(isOlderCliVersion("1.0.40", "1.0.40")).toBe(false);
    expect(isOlderCliVersion("1.1.0", "1.0.40")).toBe(false);
    expect(isOlderCliVersion("0.99.99", "1.0.0")).toBe(true);
    expect(isOlderCliVersion("1.0.40-beta.1", "1.0.40")).toBe(true);
    expect(isOlderCliVersion("1.0.40", "1.0.40-beta.1")).toBe(false);
  });

  it("offers the hint only for failures a stale runtime can cause", () => {
    expect(providerBinaryMayExplain("protocol-error")).toBe(true);
    expect(providerBinaryMayExplain("subprocess-exited")).toBe(true);
    for (const kind of ["timeout", "transport-closed", "rate-limited", "auth-required", "verification-required",
      "cloud-credentials-unavailable", "session-expired"])
      expect(providerBinaryMayExplain(kind)).toBe(false);
  });

  it("keeps only well-formed versions and never a path", () => {
    expect(parseProviderBinaryOverride({ source: "override", version: "1.0.10", bundledVersion: "1.0.40", path: "/opt/claude" }))
      .toEqual({ source: "override", version: "1.0.10", bundledVersion: "1.0.40" });
    expect(parseProviderBinaryOverride({ source: "override", version: "garbage <b>" })).toEqual({ source: "override" });
    expect(parseProviderBinaryOverride({ source: "bundled" })).toBeUndefined();
    expect(parseProviderBinaryOverride(undefined)).toBeUndefined();
  });

  it("retains the override across persistence and replay", () => {
    const notification = {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice", noticeId: "turn-failure-u1", severity: "error",
        message: "Claude exited.", turnFailure: { turnId: "u1", kind: "subprocess-exited" },
        providerBinary: { source: "override", version: "1.0.10", bundledVersion: "1.0.40" },
      },
    } as SessionNotification;
    const saved = JSON.parse(JSON.stringify(applyUpdate([], notification)));
    expect(saved[0].providerBinary).toEqual({ source: "override", version: "1.0.10", bundledVersion: "1.0.40" });
    const plain = applyUpdate([], { ...notification, update: { ...notification.update, providerBinary: undefined } } as SessionNotification);
    expect(plain[0]).not.toHaveProperty("providerBinary");
  });
});
