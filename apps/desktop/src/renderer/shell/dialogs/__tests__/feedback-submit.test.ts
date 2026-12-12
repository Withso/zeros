import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s = vi.hoisted(() => ({
  electron: true,
  logs: null as null | { resolve: (text: string) => void; reject: (error: Error) => void },
  fetch: vi.fn(),
  capture: vi.fn(),
}));

vi.mock("@/renderer/platform/runtime", () => ({
  isElectron: () => s.electron,
  nativeInvoke: vi.fn(async (command: string) => {
    if (command === "app_info") return { version: "1.2.3" };
    if (command === "logs_recent") {
      return new Promise((resolve, reject) => {
        s.logs = { resolve: (text) => resolve({ text }), reject };
      });
    }
    throw new Error(`unexpected command ${command}`);
  }),
}));
vi.mock("@/renderer/platform/observability/analytics/posthog", () => ({
  analyticsDistinctId: () => "ph-anon",
  capture: s.capture,
}));
vi.mock("@/renderer/features/auth/auth-store", () => ({
  getSession: async () => ({ access_token: "test-access" }),
}));
vi.mock("@/renderer/features/team/control-plane", () => ({
  CONTROL_PLANE_URL: "https://control.example.test",
}));
vi.mock("@/renderer/features/update/control-plane-fetch", () => ({
  controlPlaneFetch: s.fetch,
}));

import { submitFeedback } from "../../../features/feedback/submit-feedback";

const SEND = "https://control.example.test/v1/feedback";
const LOGS = "https://control.example.test/v1/feedback/logs";

function bodyOf(call: unknown[]): Record<string, unknown> {
  return JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>;
}

beforeEach(() => {
  s.electron = true;
  s.logs = null;
  s.capture.mockClear();
  s.fetch.mockReset();
  s.fetch.mockImplementation(async (url: string) =>
    url === SEND
      ? Response.json({ ok: true, feedback_id: "receipt-7" })
      : Response.json({ ok: true }),
  );
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("submitFeedback", () => {
  it("resolves once the message is delivered, before the logs are read", async () => {
    const sent = await submitFeedback({
      type: "bug",
      message: "It broke",
      includeLogs: true,
    });

    expect(s.fetch).toHaveBeenCalledTimes(1);
    expect(s.fetch.mock.calls[0]![0]).toBe(SEND);
    expect(bodyOf(s.fetch.mock.calls[0]!)).not.toHaveProperty("logs");

    let settled = false;
    void sent.logs.then(() => (settled = true));
    await vi.waitFor(() => expect(s.logs).not.toBeNull());
    expect(settled).toBe(false);

    s.logs!.resolve('{"msg":"scrubbed"}\n');
    expect(await sent.logs).toBe("attached");
  });

  it("uploads the logs with the feedback id the send returned", async () => {
    const sent = await submitFeedback({
      type: "bug",
      message: "It broke",
      includeLogs: true,
    });
    await vi.waitFor(() => expect(s.logs).not.toBeNull());
    s.logs!.resolve('{"msg":"scrubbed"}\n');
    await sent.logs;

    const [url, init] = s.fetch.mock.calls[1]! as [string, RequestInit];
    expect(url).toBe(LOGS);
    expect(init.method).toBe("POST");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-access");
    expect(bodyOf(s.fetch.mock.calls[1]!)).toEqual({
      feedback_id: "receipt-7",
      logs: '{"msg":"scrubbed"}\n',
    });
  });

  it.each([
    ["the upload is rejected", async () => {
      s.fetch.mockImplementation(async (url: string) =>
        url === SEND
          ? Response.json({ ok: true, feedback_id: "receipt-7" })
          : Response.json({ error: {} }, { status: 502 }),
      );
    }],
    ["the upload cannot reach the network", async () => {
      s.fetch.mockImplementation(async (url: string) => {
        if (url === SEND) return Response.json({ ok: true, feedback_id: "receipt-7" });
        throw new TypeError("Failed to fetch");
      });
    }],
    ["the control plane returns no feedback id", async () => {
      s.fetch.mockImplementation(async () => Response.json({ ok: true }));
    }],
  ])("keeps the send successful when %s", async (_name, arrange) => {
    await arrange();

    const sent = await submitFeedback({
      type: "feedback",
      message: "Hello",
      includeLogs: true,
    });
    await vi.waitFor(() => expect(s.logs).not.toBeNull());
    s.logs!.resolve("line\n");

    expect(await sent.logs).toBe("failed");
    expect(s.capture).toHaveBeenCalledWith("feedback_submitted", {
      feedback_type: "feedback",
      included_logs: true,
    });
    expect(console.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("line");
  });

  it("does not read or upload logs when they are left out", async () => {
    const sent = await submitFeedback({ type: "feedback", message: "Hello" });

    expect(await sent.logs).toBe("none");
    expect(s.logs).toBeNull();
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });

  it("skips the upload outside the desktop app", async () => {
    s.electron = false;

    const sent = await submitFeedback({
      type: "feedback",
      message: "Hello",
      includeLogs: true,
    });

    expect(await sent.logs).toBe("none");
    expect(s.fetch).toHaveBeenCalledTimes(1);
  });

  it("still fails the send itself when the message is not delivered", async () => {
    s.fetch.mockImplementation(async () => Response.json({}, { status: 502 }));

    await expect(
      submitFeedback({ type: "bug", message: "It broke", includeLogs: true }),
    ).rejects.toThrow("Couldn't send feedback (502)");
    expect(s.logs).toBeNull();
  });
});
