// Standalone development harness — NOT part of the shipped app.
//
// The real cards, toasts, chat question and settings group for downloads from
// the built-in browser, against a native bridge double.
//   ?view=cards | tab | chat | settings   &state=<one of STATES, for `tab` and `chat`>   &theme=light
import "../../../../../styles/zeros-tokens.css";
import "../../../../../styles/semantic-tokens.css";
import "../../../../../styles/globals.css";

import { quotedDownloadName, shortDownloadSite, type BrowserDownloadSettings, type TabDownload } from "../../../shared/browser-downloads";

const query = new URLSearchParams(window.location.search);
let settings: BrowserDownloadSettings = { permission: "ask", folder: "Downloads folder" };
window.__ZEROS_NATIVE__ = {
  async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    if (command === "browser:download-permission") settings = { ...settings, permission: args?.permission as never };
    if (command === "browser:download-folder") settings = { ...settings, folder: "~/Work/exports" };
    if (command.startsWith("browser:download-") && command !== "browser:download-tabs-closed") return settings as T;
    return null as T;
  },
  on() {
    return () => {};
  },
};

const SCOPE = "/work/boston";
const base: TabDownload = {
  id: "", frameName: "", state: "ask", fileName: "report.csv", count: 1, site: "http://localhost:5173",
  receivedBytes: 142, totalBytes: 142, folder: "Downloads",
};
const LONG_SITE = "https://accounts.google.com.signin.security.check.evil.example:8443";
const STATES: Record<string, Partial<TabDownload>> = {
  ask: {},
  "ask-several": { count: 3 },
  "ask-long-name": { fileName: `sign-in report ${"for every method and region ".repeat(6)}2026.csv` },
  "ask-long-site": { fileName: "report.csv from apple.com", site: LONG_SITE },
  loading: { state: "progress", fileName: "backup.zip", receivedBytes: 48_200_000, totalBytes: 310_000_000 },
  done: { state: "done" },
  "done-several": { state: "done", count: 3, receivedBytes: 4_820, totalBytes: 4_820, folder: "exports" },
  "not-saved": { state: "failed", failure: "not-saved", folder: "exports" },
  "not-saved-several": { state: "failed", failure: "not-saved", folder: "exports", count: 2 },
  stopped: { state: "failed", failure: "interrupted", fileName: "backup.zip" },
  off: { state: "off" },
  limit: { state: "limit" },
  "limit-long-site": { state: "limit", site: LONG_SITE },
};

const REPORT = [["Email link", 412, 3], ["Google", 286, 1], ["Company account", 97, 0], ["All methods", 795, 4]] as const;

async function main() {
  const { setPrefs } = await import("../shared/theme/store");
  setPrefs({ mode: query.get("theme") === "light" ? "light" : "dark" });
  const { useEffect } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { TooltipProvider } = await import("../shared/ui/primitives/tooltip");
  const { Toaster } = await import("../shared/ui/primitives/elements");
  const { useWorkspaceStore } = await import("../state/store");
  const { BrowserNoticeStack } = await import("../features/browser/browser-notice-stack");
  const { browserNoticeTabHost } = await import("../features/browser/browser-notice-store");
  const { presentTabDownload } = await import("../features/browser/tab-downloads");
  const { BrowserDownloadsSetting } = await import("../features/settings/browser-downloads-setting");
  const { browserConfirmationToPermissionRequest } = await import("../features/browser/browser-confirmation-store");
  const { PermissionCard } = await import("../features/agent/permission-card");

  const names = Object.keys(STATES);
  useWorkspaceStore.setState({
    workbenchByScope: {
      [SCOPE]: { tabs: names.map((id) => ({ id, type: "browser", url: "http://localhost:5173/reports/sign-in" })) },
    } as never,
  });
  const show = (name: string, tab = name) =>
    presentTabDownload({ ...base, ...STATES[name], id: `download-${name}`, frameName: `zeros-browser-${tab}` });

  function Tab({ name }: { name: string }) {
    return (
      <div className="border-border1 relative h-full overflow-hidden border-l" data-state-shown={name}>
        <div className="text-fg1 p-7 text-sm">
          <h1 className="text-lg">Sign-in report</h1>
          <p className="text-fg3 mb-6">Last 7 days</p>
          {REPORT.map(([method, signedIn, sentBack]) => (
            <p key={method} className="border-border1 flex justify-between border-b py-3">
              <span>{method}</span><span>{signedIn} · {sentBack}</span>
            </p>
          ))}
        </div>
        <BrowserNoticeStack host={browserNoticeTabHost(SCOPE, name)} />
      </div>
    );
  }

  function Chat({ name, count }: { name: string; count: number }) {
    const { fileName = base.fileName, site = base.site } = STATES[name] ?? {};
    const origin = site ?? "";
    const more = count > 1 ? ` and ${count - 1} more files` : "";
    const label = `Download ${quotedDownloadName(fileName)}${more} from ${shortDownloadSite(origin)}`;
    return (
      <PermissionCard
        chatId="fixture"
        onRecordPolicy={() => undefined}
        onRespond={() => undefined}
        request={browserConfirmationToPermissionRequest({
          version: 1, id: "confirmation-1", browserSessionId: "browser-1", workspaceId: "workspace-1", conversationId: "fixture",
          category: "download", origin, url: `${origin}/`, label, createdAt: 0, expiresAt: 1,
        } as never)}
      />
    );
  }

  function Cards() {
    return (
      <div className="grid grid-cols-2 gap-x-6 gap-y-3 p-4">
        {names.map((name) => (
          <section key={name}>
            <h2 className="text-fg3 text-xs">{name}</h2>
            <div className="relative h-24"><BrowserNoticeStack host={browserNoticeTabHost(SCOPE, name)} /></div>
          </section>
        ))}
        <section>
          <h2 className="text-fg3 mb-2 text-xs">chat, several files</h2>
          <Chat name="ask" count={3} />
        </section>
      </div>
    );
  }

  function Harness() {
    const view = query.get("view") ?? "cards";
    const state = query.get("state") ?? "ask";
    useEffect(() => {
      if (view === "cards") {
        for (const name of names) show(name);
        // Tabs that are closed by now: their end is a toast.
        show("not-saved", "closed-2");
        show("done", "closed-1");
      }
      if (view === "tab") show(state);
    }, [state, view]);
    return (
      <TooltipProvider delayDuration={500} skipDelayDuration={0}>
        <main className="bg-bg1 text-fg1 h-screen">
          {view === "chat" ? <div className="p-3"><Chat name={state} count={1} /></div> : view === "settings" ? (
            <div className="mx-auto max-w-2xl p-10"><BrowserDownloadsSetting /></div>
          ) : view === "tab" ? (
            <div className="ml-auto h-full w-full max-w-141"><Tab name={state} /></div>
          ) : (
            <Cards />
          )}
        </main>
        <Toaster />
      </TooltipProvider>
    );
  }

  createRoot(document.getElementById("root")!).render(<Harness />);
}

void main();
