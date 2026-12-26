import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { Workspace } from "../../../platform/git";

const project = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const asked = vi.hoisted(() => vi.fn((_ids: string[]) => false));
vi.mock("../../../features/remote-hosts/remote-activity", () => ({ useRemoteActivity: () => null }));
vi.mock("../../../features/agent/sessions-store", () => ({ useAnyChatWorking: asked }));
vi.mock("../../../state/store", () => ({
  useActiveChatId: () => null,
  useChats: () => [
    { id: "project", folder: project }, { id: "archived", folder: project, archived: true },
    { id: "local", folder: "/repo/ws" }, { id: "below", folder: "/repo/ws/web" },
  ],
}));
import { useWorkspaceAgentWorking } from "../use-agent-working";

const chatsFor = (path: string) => {
  const Probe = () => { useWorkspaceAgentWorking({ id: path, path } as Workspace); return null; };
  renderToStaticMarkup(createElement(Probe));
  return asked.mock.lastCall![0];
};

it("waits for the project's chats on every repository of a workspace of several", () => {
  expect(chatsFor(`${project}/web`)).toEqual(["project"]);
  expect(chatsFor(project)).toEqual(["project"]);
  expect(chatsFor("/repo/ws")).toEqual(["local"]);
  expect(chatsFor("/repo/ws/web")).toEqual(["below"]);
});
