import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";

const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const fixture = vi.hoisted(() => ({ folder: "", send: vi.fn((_args: { text: string; displayText?: string }) => true) }));
vi.mock("../../../state/store", () => ({
  useActiveChatId: () => "chat",
  useWorkspaceStore: (select: (state: unknown) => unknown) => select({ chats: [{ id: "chat", folder: fixture.folder, agentId: "codex", kind: "chat" }] }),
}));
vi.mock("../use-agent-working", () => ({ AGENT_WORKING_REASON: "", useWorkspaceAgentWorking: () => false }));
vi.mock("../use-send-to-active-chat", () => ({ useSendToActiveChat: () => fixture.send }));
vi.mock("../repository-prompts", async () => ({ ...(await import("../repository-prompt-text")), useRepositoryPrompts: () => ({}) }));
import { useRequestReview } from "../use-request-review";

const ask = (path: string) => {
  let review!: ReturnType<typeof useRequestReview>;
  const Probe = () => { review = useRequestReview({ id: path, path, baseBranch: "main" } as Workspace); return null; };
  renderToStaticMarkup(createElement(Probe));
  return { reason: review.disabledReason, sent: review.request() && fixture.send.mock.lastCall![0] };
};
beforeEach(() => fixture.send.mockClear());

it("asks the project's chat to review one repository of several, in words and not with a command of its folder", () => {
  fixture.folder = project;
  const { reason, sent } = ask(`${project}/web`);
  expect(reason).toBeNull();
  expect(sent).toMatchObject({ text: expect.stringContaining("Review the changes on this branch against main"), displayText: "Review changes" });
});

it("still uses the agent's own command where the workspace is one repository, and refuses another workspace's chat", () => {
  fixture.folder = project;
  expect(ask(project)).toMatchObject({ reason: null, sent: { text: "/review" } });
  fixture.folder = project.replace(/2$/, "3");
  expect(ask(`${project}/web`).reason).toBe("Open an agent chat in this workspace first");
});
