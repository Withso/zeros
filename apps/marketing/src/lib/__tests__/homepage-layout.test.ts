import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOME_HTML, HOME_JSON_LD } from "../../home/markup";
import { DOCS_URL, DOWNLOAD_URL, GITHUB_URL } from "../site";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

function section(id: string): string {
  const start = HOME_HTML.indexOf(`id="${id}"`);
  if (start < 0) throw new Error(`missing section ${id}`);
  const next = HOME_HTML.slice(start).search(/<section class="(section|closing)"/);
  const end = next < 0 ? HOME_HTML.length : start + next;
  return HOME_HTML.slice(start, end);
}

describe("marketing homepage", () => {
  it("mounts the homepage markup and its previews from one owner", () => {
    const home = read("apps/marketing/src/pages/HomePage.tsx");
    expect(home).toMatch(/HOME_HTML/);
    expect(home).toMatch(/startHome\(host\)/);
    expect(home).toMatch(/import '\.\.\/home\/home\.css'/);
    expect(home).toMatch(/stop\(\)/);
  });

  it("keeps the header to the logo and Download", () => {
    const header = HOME_HTML.slice(HOME_HTML.indexOf('<header class="nav"'), HOME_HTML.indexOf("</header>"));
    const links = [...header.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]);
    expect(links).toEqual(["/", DOWNLOAD_URL]);
    expect(header).toMatch(/>Download<\/a>/);
  });

  it("leads with one headline, the download and the source", () => {
    const hero = section("hero");
    expect(HOME_HTML.match(/<h1[ >]/g)).toHaveLength(1);
    expect(hero).toMatch(/Design and build with a team of agents\./);
    expect(hero).toMatch(new RegExp(`href="${DOWNLOAD_URL}"[^>]*>.*Download for Mac`));
    expect(hero).toMatch(new RegExp(`href="${GITHUB_URL}"[^>]*>.*View on GitHub`));
    expect(hero).not.toMatch(/class="hint"/);
  });

  it("shows the interactive app in the hero with every workbench surface", () => {
    const hero = section("hero");
    for (const id of ["heroWin", "hpList", "hpChats", "hpIsl", "hpInput", "hpModelBtn", "hpTabs", "hpPanes", "hpPage", "hpFx"]) {
      expect(hero, id).toMatch(new RegExp(`id="${id}"`));
    }
    const runtime = read("apps/marketing/src/home/runtime.js");
    expect(runtime).toMatch(/\['browser', 'Browser'\], \['sim', 'Simulator'\]/);
  });

  it("covers agents, design, cloud, review, trust and questions in order", () => {
    const ids = [...HOME_HTML.matchAll(/<section class="[^"]*" id="([a-z]+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["hero", "agents", "design", "cloud", "review", "how", "trust", "faq"]);
  });

  it("links the footer to docs and keeps no artifact review controls", () => {
    expect(HOME_HTML).toMatch(new RegExp(`href="${DOCS_URL}"`));
    expect(HOME_HTML).not.toMatch(/class="review"|rvTheme|setTheme/);
  });

  it("publishes structured data that matches the FAQ on the page", () => {
    const [app, faq] = HOME_JSON_LD.map((json) => JSON.parse(json));
    expect(app["@type"]).toBe("SoftwareApplication");
    expect(app.downloadUrl).toBe(DOWNLOAD_URL);
    const asked = [...section("faq").matchAll(/<summary>(.*?)<svg/g)].map((m) => m[1]);
    expect(faq.mainEntity.map((q: { name: string }) => q.name)).toEqual(asked);
  });

  it("keeps the production entry and the dev-only preview bust", () => {
    const html = read("apps/marketing/index.html");
    const vite = read("apps/marketing/vite.config.ts");
    expect(html).toMatch(/src="\/src\/main\.tsx"/);
    expect(html).not.toMatch(/boot\.tsx/);
    expect(html).toMatch(/<title>Zeros: the agentic development environment for code and design<\/title>/);
    expect(vite).toMatch(/apply: "serve"/);
    expect(vite).toMatch(/searchParams\.set\("v","plain"\)/);
  });
  it("prerenders the homepage at build time and keeps other routes on the empty shell", () => {
    const vite = read("apps/marketing/vite.config.ts");
    expect(vite).toMatch(/function prerenderHome\(\)/);
    expect(vite).toMatch(/apply: "build"/);
    expect(vite).toMatch(/spa\.html/);
    expect(vite).toMatch(/HOME_HTML/);
    const routes = ["/changelog", "/privacy", "/terms"];
    for (const file of ["apps/marketing/public/_redirects", "apps/web/scripts/assemble-marketing.mjs"]) {
      const text = read(file);
      for (const route of routes) expect(text, `${file} ${route}`).toMatch(new RegExp(`^${route}\\s+/spa\\s+200$`, "m"));
      expect(text, file).not.toMatch(/\/index\.html\s+200/);
    }
    const middleware = read("apps/web/functions/_middleware.ts");
    expect(middleware).toMatch(/new URL\("\/spa", url\.origin\)/);
    expect(middleware).toMatch(/new Set\(\["\/changelog", "\/privacy", "\/terms"\]\)/);
  });
});
