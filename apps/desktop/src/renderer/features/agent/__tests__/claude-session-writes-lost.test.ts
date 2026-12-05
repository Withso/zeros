import { describe, expect, it } from "vitest";
import { CLAUDE_SESSION_WRITES_LOST_CODE } from "@zeros/protocol/provider-notice-policy";
import { claudeSessionWritesLostToast } from "../claude-session-writes-lost";

const notice = { sessionUpdate: "error_notice", code: CLAUDE_SESSION_WRITES_LOST_CODE };

describe("Claude session writes lost toast", () => {
  it.each([
    { cloud: false, text: "Your disk is full." },
    { cloud: true, text: "The workspace disk is full." },
  ])("raises one error toast per execution (cloud: $cloud)", ({ cloud, text }) => {
    const shown = new Set<string>();
    expect(claudeSessionWritesLostToast(notice, "exec", cloud, shown)?.description).toContain(text);
    expect(claudeSessionWritesLostToast(notice, "exec", cloud, shown)).toBeNull();
    expect(claudeSessionWritesLostToast(notice, "next", cloud, shown)).not.toBeNull();
  });

  it("ignores replayed history and other notices", () => {
    expect(claudeSessionWritesLostToast({ ...notice, at: 1 }, "exec", false, new Set())).toBeNull();
    expect(claudeSessionWritesLostToast({ sessionUpdate: "error_notice", code: "other" }, "exec", false, new Set())).toBeNull();
  });
});
