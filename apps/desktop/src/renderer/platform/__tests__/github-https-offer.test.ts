import { isValidElement, type ReactElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Shown = { message: string; options: { description?: string; actions?: ReactNode; onDismiss?: () => void } };
const state = vi.hoisted(() => ({ shown: [] as Shown[], dismissed: [] as unknown[] }));
vi.mock("../../shared/ui/primitives/elements", () => ({
  toast: {
    warning: (message: string, options: Shown["options"]) => { state.shown.push({ message, options }); },
    dismiss: (id: unknown) => { state.dismissed.push(id); },
  },
}));

import { cloudWorkspaceKey } from "../bridge/cloud-workspace-key";
import { GITHUB_HTTPS_PROMPT_LIFETIME_MS, withGithubHttpsOffer } from "../github-https-offer";

const offerError = { name: "GitError", code: "NETWORK_ERROR", message: "git push failed", context: { githubHttpsOffer: "offer-1" } };

function click(label: string): void {
  const actions = state.shown.at(-1)!.options.actions as ReactElement<{ children: ReactElement[] }>;
  const button = actions.props.children.find(
    (child) => isValidElement(child) && (child.props as { children?: unknown }).children === label,
  ) as ReactElement<{ onClick: () => void }>;
  button.props.onClick();
}

async function shown(): Promise<void> {
  await vi.waitFor(() => expect(state.shown.length).toBeGreaterThan(0));
}

beforeEach(() => {
  state.shown = [];
  state.dismissed = [];
});

describe("GitHub HTTPS offer", () => {
  it("asks once and retries the same operation once over HTTPS", async () => {
    const run = vi.fn().mockRejectedValueOnce(offerError).mockResolvedValueOnce("pushed");
    const answer = vi.fn().mockResolvedValue(undefined);
    const result = withGithubHttpsOffer("ws-1", run, answer);
    await shown();
    expect(state.shown[0]).toMatchObject({
      message: "GitHub over SSH is blocked on this network",
      options: { description: "Use HTTPS for this repository?" },
    });
    click("Use HTTPS");
    await expect(result).resolves.toBe("pushed");
    expect(answer).toHaveBeenCalledWith("offer-1", "https");
    expect(run).toHaveBeenCalledTimes(2);
    expect(state.shown).toHaveLength(1);
  });

  it("keeps the original error after Not now or a dismissed prompt", async () => {
    for (const decline of [() => click("Not now"), () => state.shown.at(-1)!.options.onDismiss!()]) {
      state.shown = [];
      const run = vi.fn().mockRejectedValue(offerError);
      const answer = vi.fn().mockResolvedValue(undefined);
      const result = withGithubHttpsOffer("ws-1", run, answer);
      await shown();
      decline();
      await expect(result).rejects.toBe(offerError);
      expect(answer).toHaveBeenCalledWith("offer-1", "not-now");
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  it("passes other failures and cloud workspaces through without asking", async () => {
    const plain = { ...offerError, context: {} };
    await expect(withGithubHttpsOffer("ws-1", () => Promise.reject(plain), vi.fn())).rejects.toBe(plain);
    const cloud = cloudWorkspaceKey({
      organizationId: "22222222-2222-4222-8222-222222222222",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    });
    await expect(withGithubHttpsOffer(cloud, () => Promise.reject(offerError), vi.fn())).rejects.toBe(offerError);
    expect(state.shown).toEqual([]);
  });

  it("says the offer expired when the engine no longer has it", async () => {
    const run = vi.fn().mockRejectedValue(offerError);
    const result = withGithubHttpsOffer("ws-1", run, vi.fn().mockRejectedValue(new Error("expired")));
    await shown();
    click("Use HTTPS");
    await expect(result).rejects.toMatchObject({ code: "NETWORK_ERROR", remediation: expect.stringMatching(/HTTPS offer expired/) });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("closes with the offer and releases the operation with an expiry error", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn().mockRejectedValue(offerError);
      const answer = vi.fn();
      const result = withGithubHttpsOffer("ws-1", run, answer);
      const settled = expect(result).rejects.toMatchObject({
        code: "NETWORK_ERROR",
        remediation: expect.stringMatching(/HTTPS offer expired/),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(state.shown).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(GITHUB_HTTPS_PROMPT_LIFETIME_MS);
      await settled;
      expect(state.dismissed).toEqual(["github-https:ws-1"]);
      expect(answer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
