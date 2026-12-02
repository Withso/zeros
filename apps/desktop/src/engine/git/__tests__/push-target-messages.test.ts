// Toasts show a Git error's remediation in place of its message
// (renderer gitErrorDescription), so each refusal's whole explanation must be
// what a toast shows.
import { describe, expect, it } from "vitest";
import {
  forkPullUnavailableError,
  forkPushError,
  pushRejectedError,
  pushRemoteMismatchError,
  type WorkspacePushTarget,
} from "../push-target";

const shown = (error: { remediation?: string; message: string }) => error.remediation ?? error.message;
const fork: WorkspacePushTarget = { remote: "origin", branch: "topic", fork: "contributor/repo", pullRef: null };

describe("continued-branch refusals in a toast", () => {
  it("name what happened, not only what to do", () => {
    expect(shown(pushRejectedError("topic", null))).toBe(
      "Someone else pushed to topic. Pull their changes, then push again.",
    );
    expect(shown(forkPushError(fork))).toContain("This pull request's branch topic is in contributor/repo.");
    expect(shown(forkPullUnavailableError(fork))).toContain("its pull request ref isn't recorded");
    expect(shown(pushRemoteMismatchError({ ...fork, fork: null }, "upstream"))).toContain(
      "This workspace publishes to origin/topic, not upstream.",
    );
  });
});
