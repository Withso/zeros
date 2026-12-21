import { chromium } from "@playwright/test";
import { systemEnvironment } from "../dev-environment/state.mjs";
import { startEgressGuard } from "../native-alpha/egress.mjs";
import { Unverified } from "./run.mjs";

// GitHub needs its own interactive profile. Never route it through the WorkOS browser.
export async function openTesterBrowser(start, tester, id, signal) {
  if (!process.stderr.isTTY) throw new Unverified();
  signal.throwIfAborted();
  const proxy = await startEgressGuard({ allowed: ["github.com", "github.githubassets.com", "dev-api.zeros.build"] });
  let browser;
  const close = () => browser?.close().catch(() => {});
  try {
    browser = await chromium.launch({ headless: false, env: systemEnvironment(), proxy: { server: proxy.url } });
    signal.addEventListener("abort", close, { once: true });
    signal.throwIfAborted();
    const page = await browser.newPage({ serviceWorkers: "block" });
    const params = new URL(start).searchParams;
    const callback = url => url.origin + url.pathname === params.get("redirect_uri") &&
      url.searchParams.getAll("state").length === 1 && url.searchParams.get("state") === params.get("state") &&
      url.searchParams.getAll("code").length === 1 && !!url.searchParams.get("code");
    await page.context().route("**/*", route => {
      const request = route.request();
      const url = new URL(request.url());
      const allowed = url.origin === "https://github.com" ||
        (!request.isNavigationRequest() && url.origin === "https://github.githubassets.com") ||
        (request.isNavigationRequest() && callback(url));
      return allowed ? route.continue() : route.abort();
    });
    process.stderr.write("Use github_dev_tester_credential for preview " + id + ", fixture a. Sign in as " + tester + " only in the separate GitHub browser and choose Continue.\n");
    await page.goto(start, { waitUntil: "domcontentloaded" });
    await page.getByText("GitHub access updated", { exact: true }).first().waitFor({ timeout: 300_000 });
    if (!callback(new URL(page.url()))) throw new Unverified();
  } catch { throw new Unverified(); }
  finally {
    signal.removeEventListener("abort", close);
    await close();
    await proxy.close();
  }
}
