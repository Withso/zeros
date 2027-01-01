// Standalone development harness — NOT part of the shipped app.
//
// The real update notice against a native bridge double.   &theme=light
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";

const query = new URLSearchParams(window.location.search);
const handlers = new Map<string, Set<(payload: unknown) => void>>();
const calls: string[] = [];
let status: Record<string, unknown> = { kind: "idle", revision: 1 };
const send = (event: string, payload: unknown) => { for (const handler of handlers.get(event) ?? []) handler(payload); };
const publish = (next: Record<string, unknown>) => {
  status = { ...next, revision: (status.revision as number) + 1 };
  send("updater-status", status);
};
window.__ZEROS_NATIVE__ = {
  async invoke<T>(command: string): Promise<T> {
    calls.push(command);
    if (command === "updater_status") return status as T;
    if (command === "updater_install") publish({ ...status, installing: true });
    return null as T;
  },
  on<T>(event: string, handler: (payload: T) => void) {
    const all = handlers.get(event) ?? new Set();
    handlers.set(event, all.add(handler as never));
    return () => { all.delete(handler as never); };
  },
};
Object.assign(window, { updateNotice: { calls, firstPress: (press: unknown) => send("first-press", press) } });

async function main() {
  const { setPrefs } = await import("../shared/theme/store");
  setPrefs({ mode: query.get("theme") === "light" ? "light" : "dark" });
  const { createRoot } = await import("react-dom/client");
  const { Toaster } = await import("../shared/ui/primitives/elements");
  const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
  const { UpdateNotifications } = await import("../features/update/update-notifications");
  const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } = await import("../shared/ui/primitives/dropdown-menu");
  createRoot(document.getElementById("root")!).render(
    <TooltipProvider>
      <div className="text-fg1 p-10 text-sm">
        <DropdownMenu><DropdownMenuTrigger>Menu</DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>One</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
      </div>
      <UpdateNotifications />
      <Toaster />
    </TooltipProvider>,
  );
  setTimeout(() => publish({ kind: "ready", version: "0.1.36" }), 200);
}
void main();
