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
    expect(parseCliVersion("v1.2.3")).toBe("1.2.3");
    expect(parseCliVersion("tool v2.0.1\n")).toBe("2.0.1");
    expect(parseCliVersion("Claude Code version 1.0.10.")).toBe("1.0.10");
    expect(parseCliVersion("1.2.3.4")).toBeNull();
  });

  it("compares by major.minor.patch with pre-releases first", () => {
    expect(isOlderCliVersion("1.0.10", "1.0.40")).toBe(true);
    expect(isOlderCliVersion("1.0.40", "1.0.40")).toBe(false);
    expect(isOlderCliVersion("1.1.0", "1.0.40")).toBe(false);
    expect(isOlderCliVersion("0.99.99", "1.0.0")).toBe(true);
    expect(isOlderCliVersion("1.0.40-beta.1", "1.0.40")).toBe(true);
    expect(isOlderCliVersion("1.0.40", "1.0.40-beta.1")).toBe(false);
  });

  it("offers the hint only for runtime causes the classified kind agrees with", () => {
    expect(providerBinaryMayExplain("protocol-error", "cli_version_too_old")).toBe(true);
    expect(providerBinaryMayExplain("transport-closed", "process-exited")).toBe(true);
    expect(providerBinaryMayExplain("transport-closed", "disconnected")).toBe(true);
    expect(providerBinaryMayExplain("transport-closed", "cli_version_too_old")).toBe(false);
    for (const kind of ["timeout", "rate-limited", "auth-required", "verification-required",
      "cloud-credentials-unavailable", "session-expired", "subprocess-exited"])
      expect(providerBinaryMayExplain(kind, "process-exited")).toBe(false);
  });

  it("keeps only well-formed versions and never a path", () => {
    expect(parseProviderBinaryOverride({ source: "override", cause: "process-exited", version: "1.0.10", bundledVersion: "1.0.40", path: "/opt/claude" }))
      .toEqual({ source: "override", cause: "process-exited", version: "1.0.10", bundledVersion: "1.0.40" });
    expect(parseProviderBinaryOverride({ source: "override", cause: "process-exited", version: 10, bundledVersion: "garbage <b>" }))
      .toEqual({ source: "override", cause: "process-exited" });
    expect(parseProviderBinaryOverride({ source: "override", cause: "billing_error" })).toBeUndefined();
    expect(parseProviderBinaryOverride({ source: "override" })).toBeUndefined();
    expect(parseProviderBinaryOverride({ source: "bundled", cause: "process-exited" })).toBeUndefined();
    expect(parseProviderBinaryOverride(undefined)).toBeUndefined();
  });

  it("retains the override across persistence and replay", () => {
    const notification = {
      sessionId: "s",
      update: {
        sessionUpdate: "error_notice", noticeId: "turn-failure-u1", severity: "error",
        message: "Claude exited.", turnFailure: { turnId: "u1", kind: "protocol-error" },
        providerBinary: { source: "override", cause: "process-exited", version: "1.0.10", bundledVersion: "1.0.40" },
      },
    } as SessionNotification;
    const saved = JSON.parse(JSON.stringify(applyUpdate([], notification)));
    expect(saved[0].providerBinary).toEqual({ source: "override", cause: "process-exited", version: "1.0.10", bundledVersion: "1.0.40" });
    const plain = applyUpdate([], { ...notification, update: { ...notification.update, providerBinary: undefined } } as SessionNotification);
    expect(plain[0]).not.toHaveProperty("providerBinary");
  });
});
