// What a person sees in the packaged app: after a first sign-in with two organizations, and in the details of a workspace that is just waking.
import type { Page } from "@playwright/test";
import { openCloudWorkspace } from "./connect-live-app";

type Seen = { at: number; what: string };
const pause = (ms: number) => new Promise(done => setTimeout(done, ms));

/** Looks five times a second and notes each change, until told to stop. */
export function watchFirstLook(page: () => Page | undefined, picture: (name: string) => Promise<unknown>) {
  const seen: Seen[] = [], from = Date.now(); let last = "", stopped = false, pictures = 0;
  const done = (async () => {
    while (!stopped) {
      const what = await page()?.evaluate(() => {
        const shown = (element: Element | null) => !!element && (element as HTMLElement).getClientRects().length > 0, text = document.body.innerText;
        const has = (words: string) => text.includes(words);
        return [has("Sign in") && !document.querySelector("[data-app-rail]") ? "sign-in" : "", shown(document.querySelector("[data-app-rail]")) ? "app" : "",
          shown(document.querySelector('main[aria-labelledby="create-workspace-title"]')) ? "CREATE PAGE" : "", has("No workspaces yet") ? "NO WORKSPACES YET" : "",
          [...document.querySelectorAll("button, a, [role=button]")].some(element => /^Open (workspace )?Files live/.test(element.getAttribute("aria-label") ?? "") && shown(element) && !element.closest("[data-app-sidebar], nav, aside")) ? "HOME CARDS" : "", has("Files live 1") ? "files-live-1" : "", has("Files live 2") ? "files-live-2" : "", document.querySelector('main [aria-busy="true"], [aria-busy="true"] main') ? "busy" : ""].filter(Boolean).join("+");
      }).catch(() => undefined);
      if (what !== undefined && what !== last) { last = what; seen.push({ at: Date.now() - from, what: what || "blank" }); if (what.includes("app") && pictures < 8) await picture(`first-${++pictures}`).catch(() => {}); }
      await pause(200);
    }
  })();
  return { seen, async stop() { stopped = true; await done; } };
}

/** Opens a sleeping workspace, its details at once, and notes what the details say while it wakes. */
export async function detailsWhileWaking(page: Page, title: string, picture: (name: string) => Promise<unknown>) {
  await openCloudWorkspace(page, title);
  const from = Date.now(), panel = page.getByRole("dialog", { name: "Cloud workspace details", exact: true }), seen: Seen[] = []; let last = "";
  await page.getByRole("button", { name: /, Cloud workspace(,|$)/ }).filter({ visible: true }).first().click({ timeout: 20_000 });
  await panel.waitFor({ timeout: 20_000 });
  for (; Date.now() - from < 75_000; await pause(250)) {
    const text = await panel.innerText().catch(() => ""), what = [/Starting|Waking/.exec(text)?.[0], /\bRunning\b/.exec(text)?.[0], /\bAsleep|Stopped\b/.exec(text)?.[0],
      /Connected (?:machines|Macs)/.exec(text)?.[0], /Linked files/.exec(text)?.[0], /Couldn.t [^\n]*/.exec(text)?.[0]].filter(Boolean).join("+") || "details";
    if (what !== last) { last = what; seen.push({ at: Date.now() - from, what }); await picture(`waking-${seen.length}`).catch(() => {}); }
  }
  return seen;
}
