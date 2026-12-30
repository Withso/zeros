// What Electron does for pages of other computers (remote-pages.ts).
import path from "node:path";
import { app, net, session, WebContentsView } from "electron";
import type { RemotePagesDeps } from "./remote-pages";

const PROBE_MS = 5_000;

export const pageViews: Omit<RemotePagesDeps<WebContentsView>, "line"> = {
  // Beside the sessions' own folders, so that both are always of the same profile.
  root: () => path.join(app.getPath("sessionData"), "remote-pages"),
  partitions: () => path.join(app.getPath("sessionData"), "Partitions"),
  session: partition => session.fromPartition(partition),
  view: from => new WebContentsView({ webPreferences: { session: from, sandbox: true, contextIsolation: true, nodeIntegration: false } }),
  probe: (from, url, credentials) => new Promise((done, fail) => {
    const asks = net.request({ session: from, url, cache: "no-store" });
    const late = setTimeout(() => { fail(new Error("A page's way out doesn't answer.")); asks.abort(); }, PROBE_MS);
    asks.on("login", (proxy, answer) => answer(...credentials(proxy) ?? []));
    asks.on("response", answer => { clearTimeout(late); answer.on("data", () => {}); done(answer.statusCode); });
    asks.on("error", error => { clearTimeout(late); fail(error); });
    asks.end();
  }),
};
