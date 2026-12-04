// "Today" frames: the real app shell from the sidebar development harness
// (sidebar, conversation, workbench, Customize, Settings) with synthetic data.
// The Playground drives it from the parent page through postMessage.
import { useWorkspaceStore } from "../state/workspace-store";

type Command =
  | { type: "page"; page: "customize" | "settings" | "dashboard" | "create" | "workspace" }
  | { type: "theme"; theme: "dark" | "light" };

function applyTheme(theme: "dark" | "light") {
  const html = document.documentElement;
  html.dataset.theme = theme;
  html.classList.toggle("dark", theme === "dark");
}

const params = new URLSearchParams(location.search);
applyTheme(params.get("theme") === "light" ? "light" : "dark");

await import("./app-fixture");

function run(command: Command) {
  if (command.type === "theme") return applyTheme(command.theme);
  if (command.type === "page") {
    if (command.page === "workspace") {
      const chat = useWorkspaceStore.getState().chats[0];
      if (chat) useWorkspaceStore.setState({ activeChatId: chat.id, lastWorkspaceFolder: chat.folder });
    }
    useWorkspaceStore.getState().dispatch({ type: "SET_ACTIVE_PAGE", page: command.page });
  }
}

const initial = params.get("page");
if (initial) requestAnimationFrame(() => run({ type: "page", page: initial as never }));
window.addEventListener("message", (event) => {
  if (event.source === window.parent && event.data?.playground) run(event.data.playground as Command);
});
