import { afterEach, describe, it, expect, vi } from "vitest";
import {
  friendlyAuthError,
  safeBrowserSignInStartError,
  workOSSignInFailureMessage,
} from "../auth-errors";

afterEach(() => vi.restoreAllMocks());

describe("friendlyAuthError", () => {
  it("maps rate-limit errors to calm copy", () => {
    expect(friendlyAuthError("Email rate limit exceeded")).toMatch(/too many attempts/i);
    expect(friendlyAuthError("For security purposes, you can only request this after 47 seconds")).toMatch(
      /too many attempts/i,
    );
  });

  it("maps expired/invalid/token errors to one generic 'incorrect or expired' message", () => {
    const expected = "That code is incorrect or has expired. Request a new one.";
    expect(friendlyAuthError("Token has expired")).toBe(expected);
    expect(friendlyAuthError("Invalid login credentials")).toBe(expected);
    expect(friendlyAuthError("Token not found")).toBe(expected);
  });

  it("maps network errors to a connection message", () => {
    expect(friendlyAuthError("Failed to fetch")).toMatch(/connection/i);
    expect(friendlyAuthError("network error")).toMatch(/connection/i);
  });

  // ENUMERATION-NEUTRALITY GUARD. A 'sign-ups not allowed' style error (which a
  // future shouldCreateUser:false path would surface for UNKNOWN emails only)
  // must NOT produce per-address copy — otherwise it becomes an account-existence
  // oracle. It must collapse to the SAME generic message as any other unmapped
  // error, so existing vs unknown addresses are indistinguishable.
  it("does NOT leak account existence via a 'sign-ups disabled' message", () => {
    const generic = friendlyAuthError("some totally unmapped backend error");
    expect(friendlyAuthError("Signups not allowed for this instance")).toBe(generic);
    expect(friendlyAuthError("Email signups are not allowed")).toBe(generic);
    // It must never echo an address-specific phrase.
    expect(friendlyAuthError("Signups not allowed for this instance")).not.toMatch(/this address|disabled for/i);
  });

  it("never surfaces raw backend text for an unmapped error", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const secretish = "PostgREST error 42501: permission denied for table users";
    const out = friendlyAuthError(secretish);
    expect(out).toBe("Something went wrong. Please try again.");
    expect(out).not.toContain("PostgREST");
    expect(debug).toHaveBeenCalledWith("[auth] unmapped auth error");
    expect(JSON.stringify(debug.mock.calls)).not.toContain(secretish);
  });

  it("never surfaces native browser-open details", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const secretish = new Error(
      "Failed to open https://example.test/?state=private-state",
    );

    expect(safeBrowserSignInStartError(secretish)).toBe(
      "Couldn't start sign-in. Please try again.",
    );
    expect(debug).toHaveBeenCalledWith("[auth] browser sign-in start failed");
    expect(JSON.stringify(debug.mock.calls)).not.toContain("private-state");
  });

  it.each(["exchange_failed", "callback_invalid", "unknown", "constructor", "known@example.test", "new@example.test"])(
    "keeps the generic browser guidance fixed for %s", reason => {
      expect(workOSSignInFailureMessage(reason, "ZR-ABCD-2345")).toBe(
        "We couldn't finish signing you in from the browser. Please try again. If it keeps happening, contact hi@zeros.build.",
      );
    },
  );

  it("gives fixed certificate guidance without any provider detail", () => {
    expect(workOSSignInFailureMessage("certificate_untrusted", "ZR-ABCD-2345")).toBe(
      "Zeros doesn't trust this network's certificate. Ask your IT team, then click Sign in again.",
    );
  });

  it("distinguishes the sign-in service from the account lookup", () => {
    expect(workOSSignInFailureMessage("exchange_unavailable", "ZR-ABCD-2345")).toBe(
      "We couldn't reach the sign-in service. Check your connection and click Sign in again.",
    );
    expect(workOSSignInFailureMessage("account_failed", null)).toBe(
      "We signed you in, but couldn't reach your Zeros account. Check your connection and click Sign in again.",
    );
  });

  it("explains reviewed recovery without trusting an arbitrary locator", () => {
    expect(
      workOSSignInFailureMessage(
        "account_recovery_required",
        "ZR-ABCD-2345",
      ),
    ).toMatch(/ZR-ABCD-2345/);
    expect(
      workOSSignInFailureMessage(
        "account_recovery_required",
        "<script>alert(1)</script>",
      ),
    ).not.toContain("script");
    expect(workOSSignInFailureMessage("account_exists", null)).toMatch(
      /original sign-in method/i,
    );
    expect(workOSSignInFailureMessage("browser_open_failed", null)).toBe(
      "Couldn't open your browser. Click Sign in to try again.",
    );
  });

  it("distinguishes deleted-identity recovery from a failed sign-in or fresh signup", () => {
    const message = workOSSignInFailureMessage(
      "account_recovery_required",
      "ZR-ABCD-2345",
    );

    expect(message).toContain("Your sign-in succeeded");
    expect(message).toContain("previous login identity");
    expect(message).toContain("was deleted");
    expect(message).toContain("Your account data is preserved");
    expect(message).toContain("Signing up again won't restore access");
    expect(message).toContain("Contact hi@zeros.build for a reviewed recovery");
    expect(message).toContain("Recovery code: ZR-ABCD-2345");
    expect(message).not.toMatch(/check your connection|click sign in to try again/i);
  });
});
