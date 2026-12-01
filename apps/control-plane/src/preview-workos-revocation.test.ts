import { describe, expect, it, vi } from "vitest";
import { createPreviewDesktopRevocationRoutes } from "./preview-workos-revocation.js";

const preview = { id: "preview1", proof: "a".repeat(64), appOrigin: "https://dev-app.zeros.build" };
const verify = async () => ({ subject: "user_fixture", sessionId: "session_current" });

function fixture() {
  const fetcher = vi.fn<typeof fetch>();
  const block = vi.fn(async (_subject: string, _sessions: string[]) => {});
  const route = createPreviewDesktopRevocationRoutes(preview, verify, block, fetcher);
  const request = (scope: string, extra?: object) => route.request("/auth/desktop-revoke", {
    method: "POST", headers: { authorization: "Bearer synthetic-token", "content-type": "application/json" },
    body: JSON.stringify({ scope, ...extra }),
  });
  return { block, fetcher, request };
}

describe("preview desktop sign-out", () => {
  it("blocks the exact sessions before provider revocation and exposes only the count", async () => {
    const { block, fetcher, request } = fixture();
    fetcher.mockResolvedValueOnce(Response.json({ session_ids: ["session_current", "session_other"] }));
    fetcher.mockImplementationOnce(async (url, init) => {
      expect(String(url)).toBe("https://internal.zeros.build/dev-workos/v1/desktop-revoke");
      expect(init).toMatchObject({ method: "POST", redirect: "error", credentials: "omit" });
      expect(new Headers(init?.headers).get("x-zeros-preview-workos-proof")).toBe(preview.proof);
      expect(JSON.parse(String(init?.body))).toEqual({ scope: "all", phase: "complete" });
      expect(block).toHaveBeenCalledWith("user_fixture", ["session_current", "session_other"]);
      return Response.json({ revoked: 2 });
    });
    const response = await request("all");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ revoked: 2 });
  });

  it("rejects a wider current-session result and caller-supplied target fields", async () => {
    const { block, fetcher, request } = fixture();
    expect((await request("all", { subject: "user_other" })).status).toBe(400);
    fetcher.mockResolvedValueOnce(Response.json({ session_ids: ["session_current", "session_other"] }));
    expect((await request("current")).status).toBe(503);
    expect(block).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("fails closed if durable product denial or provider confirmation fails", async () => {
    const { block, fetcher, request } = fixture();
    fetcher.mockResolvedValueOnce(Response.json({ session_ids: ["session_current"] }));
    block.mockRejectedValueOnce(new Error("unavailable"));
    expect((await request("current")).status).toBe(503);
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(Response.json({ session_ids: ["session_current"] }));
    fetcher.mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await request("current")).status).toBe(503);
    expect(block).toHaveBeenCalledTimes(2);
  });
});
