// ──────────────────────────────────────────────────────────
// Feedback submission → the authenticated control plane
// ──────────────────────────────────────────────────────────
//
// The Help → Feedback modal calls submitFeedback(); the Railway control plane
// turns it into an Intercom conversation and/or Linear issue.
//
// What we send is intentional — the user's own words to our support — plus a
// little safe metadata (type, app version). Unless the user unticks
// "Include logs", the secret-scrubbed recent log tail follows the message to
// the same feedback (viewable beforehand via the dialog's View button). NEVER
// keys or unscrubbed credentials.
//
// We do NOT send an address. The control plane takes the sender's identity from
// its verified account session, so the address Intercom shows is one the
// sign-in provider verified. The modal used to have an "Email (optional)" field and trusted it,
// which meant anyone holding the old bundled shared secret could impersonate
// an address.
// ──────────────────────────────────────────────────────────

import { isElectron, nativeInvoke } from "@/renderer/platform/runtime";
import {
  analyticsDistinctId,
  capture,
} from "@/renderer/platform/observability/analytics/posthog";
import { getSession } from "@/renderer/features/auth/auth-store";
import { CONTROL_PLANE_URL } from "@/renderer/features/team/control-plane";
import { controlPlaneFetch } from "../update/control-plane-fetch";
import type { FeedbackType } from "./feedback-types";

export type { FeedbackType } from "./feedback-types";

export interface FeedbackInput {
  type: FeedbackType;
  message: string;
  /** Coarse surface the user was on (e.g. "chat"). Metadata only. */
  area?: string;
  /** Attach the recent app logs (JSONL tail, secret-scrubbed by the main
   *  process — see apps/desktop/electron/ipc/commands/logs.ts). */
  includeLogs?: boolean;
}

export type FeedbackLogsOutcome = "none" | "attached" | "failed";

export interface FeedbackSent {
  /** Settles once the logs are attached or given up on; never rejects. */
  logs: Promise<FeedbackLogsOutcome>;
}

/** Client-side ceiling on the log payload — matches the backend's MAX_LOGS so
 *  the request body stays comfortably under control-plane/Intercom limits. The main
 *  process already applies this same cap to logs_recent AND the "View" export
 *  (apps/desktop/electron/ipc/commands/logs.ts MAX_EXPORT_CHARS), so View is byte-identical
 *  to what we submit; this slice is a defensive backstop only. */
const MAX_LOGS_CHARS = 500_000;

/** Fetch the scrubbed recent-log tail from the main process. Returns
 *  undefined outside Electron or when the store is empty/unavailable. */
export async function recentLogsForFeedback(): Promise<string | undefined> {
  if (!isElectron()) return undefined;
  try {
    const res = await nativeInvoke<{ text?: string }>("logs_recent");
    const text = res?.text ?? "";
    if (!text) return undefined;
    // Keep the TAIL when over the cap — newest records matter most.
    return text.length > MAX_LOGS_CHARS ? text.slice(-MAX_LOGS_CHARS) : text;
  } catch {
    return undefined;
  }
}

const FEEDBACK_URL = CONTROL_PLANE_URL
  ? `${CONTROL_PLANE_URL}/v1/feedback`
  : null;
const FEEDBACK_LOGS_URL = FEEDBACK_URL ? `${FEEDBACK_URL}/logs` : null;

/** Whether feedback submission is wired in this build. The Help menu hides
 *  "Send feedback" when this is false.
 *
 *  Feedback now follows the same environment-specific control-plane URL as
 *  organizations. Auth rides on the user's own session, so there is no second
 *  endpoint or build-time credential to drift across Alpha/Production. */
export function isFeedbackConfigured(): boolean {
  return !!FEEDBACK_URL;
}

async function appVersion(): Promise<string | undefined> {
  if (!isElectron()) return undefined;
  try {
    const info = await nativeInvoke<{ version?: string }>("app_info");
    return info?.version;
  } catch {
    return undefined;
  }
}

async function accessToken(): Promise<string | undefined> {
  return (await getSession())?.access_token;
}

/** Attach logs to feedback that was already sent. Runs after Send has
 *  returned, so a failure here is logged quietly and never reaches the user. */
async function attachLogs(
  feedbackId: string | null,
  pending: Promise<string | undefined>,
): Promise<FeedbackLogsOutcome> {
  try {
    const logs = await pending;
    if (!logs) return "none";
    // A control plane from before log attachment returns no feedback id.
    if (!feedbackId || !FEEDBACK_LOGS_URL) throw new Error("no feedback id");
    const token = await accessToken();
    if (!token) throw new Error("signed out");
    const res = await controlPlaneFetch(FEEDBACK_LOGS_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ feedback_id: feedbackId, logs }),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return "attached";
  } catch (error) {
    console.warn(
      "[feedback] Logs weren't attached to sent feedback:",
      error instanceof Error ? error.message : "unknown error",
    );
    return "failed";
  }
}

async function feedbackIdFrom(res: Response): Promise<string | null> {
  try {
    const body: unknown = await res.json();
    const id = (body as { feedback_id?: unknown } | null)?.feedback_id;
    return typeof id === "string" && id ? id : null;
  } catch {
    return null;
  }
}

/** Submit feedback to the control plane. Resolves as soon as the message is
 *  delivered; any logs follow in the background (see FeedbackSent.logs).
 *  Throws a user-facing Error on failure (the caller toasts it). */
export async function submitFeedback(
  input: FeedbackInput,
): Promise<FeedbackSent> {
  if (!FEEDBACK_URL) {
    throw new Error("Feedback isn't set up in this build yet.");
  }
  const message = input.message.trim();
  if (!message) throw new Error("Please write a message first.");

  const token = await accessToken();
  if (!token) {
    throw new Error("Please sign in to send feedback.");
  }

  const res = await controlPlaneFetch(FEEDBACK_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      type: input.type,
      message,
      area: input.area,
      app_version: await appVersion(),
      // Anonymous PostHog id so the report can be cross-referenced with the
      // sender's events / error-tracking issues (those sync to the tracker).
      posthog_distinct_id: analyticsDistinctId(),
    }),
  });
  if (res.status === 401) {
    // The session lapsed between opening the modal and sending. Say so plainly
    // rather than "couldn't send (401)" — the fix is a sign-in, not a retry.
    throw new Error("Your session expired. Sign in again to send feedback.");
  }
  if (!res.ok) {
    throw new Error(
      `Couldn't send feedback (${res.status}). Please try again.`,
    );
  }
  // Product signal only — type + whether logs were requested. NEVER the
  // message or the logs themselves (PostHog is metadata-only by contract).
  capture("feedback_submitted", {
    feedback_type: input.type,
    included_logs: Boolean(input.includeLogs),
  });
  const feedbackId = await feedbackIdFrom(res);
  // The main process reads and scrubs the tail synchronously, so it starts
  // only after the message is delivered rather than racing the send's own IPC.
  return {
    logs: input.includeLogs
      ? attachLogs(feedbackId, recentLogsForFeedback())
      : Promise.resolve("none"),
  };
}
