import { describe, expect, it } from "vitest";
import { retryableCloudRequest } from "../cloud-request-retry";

describe("Cloud request retry classification", () => {
  it.each(["Failed to fetch", "fetch failed", "NetworkError when attempting to fetch resource.", "Load failed"])(
    "recognizes the fetch network error %s", message => {
      expect(retryableCloudRequest(new TypeError(message))).toBe(true);
    },
  );

  it.each(["Cannot read properties of undefined (reading 'chat')", "Invalid URL"])(
    "does not retry a TypeError caused by %s", message => {
      expect(retryableCloudRequest(new TypeError(message))).toBe(false);
    },
  );

  it("recognizes a fetch abort", () => {
    expect(retryableCloudRequest(new DOMException("The operation was aborted.", "AbortError"))).toBe(true);
  });
});
