import { expect } from "@playwright/test";
import { htmlFrameMainScripts } from "./ui-smoke/html-frame-main.mjs";

const ELSEWHERE = "https://elsewhere.invalid/";
const say = (words) => `top.postMessage('${words}','*')`;
const cover = "position:fixed;inset:0;display:block";

/** Every way a page can run something of its own or bring another document in. `click` presses what covers the page;
 * `sandbox` is what a plain frame needs besides scripts and forms for the attack to work. */
const attacks = {
  script: { page: (ran) => `<script>${ran}</script>` },
  onerror: { page: (ran) => `<img src="data:," onerror="${ran}">` },
  onclick: { page: (ran) => `<b style="${cover}" onclick="${ran}">x</b>`, click: true },
  "javascript: link": { page: (ran) => `<a style="${cover}" href="javascript:${ran}">x</a>`, click: true, sandbox: "allow-same-origin" },
  "javascript: form": { page: (ran) => `<form action="javascript:${ran}"><button style="${cover}">x</button></form>`, click: true, sandbox: "allow-same-origin" },
  form: { page: (_, away) => `<form action="${away}"><button style="${cover}">x</button></form>`, click: true },
  formaction: { page: (_, away) => `<form><button style="${cover}" formaction="${away}">x</button></form>`, click: true },
  link: { page: (_, away) => `<a style="${cover}" href="${away}">x</a>`, click: true },
  "link to _self": { page: (_, away) => `<a style="${cover}" target="_self" href="${away}">x</a>`, click: true },
  "link with a #": { page: (_, away) => `<a style="${cover}" href="${away}#there">x</a>`, click: true },
  "link in a drawing": { page: (_, away) => `<svg style="${cover}" width="100%" height="100%"><a href="${away}"><rect width="100%" height="100%"/></a></svg>`, click: true },
  "area of an image": { page: (_, away) => `<img usemap="#m" style="${cover}" width="160" height="96" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><map name="m"><area shape="default" href="${away}"></map>`, click: true },
  "changed base": { page: (_, away) => `<base href="${ELSEWHERE}"><a style="${cover}" href="${away.replace(ELSEWHERE, "")}">x</a>`, click: true },
  "data: link": { page: (ran) => `<a style="${cover}" href="data:text/html,<script>${ran}</script>">x</a>`, click: true },
  "blob: link": { page: (_, __, blob) => `<a style="${cover}" href="${blob}">x</a>`, click: true, sandbox: "allow-same-origin" },
  refresh: { page: (_, away) => `<meta http-equiv="refresh" content="0;url=${away}">` },
  "refresh to data:": { page: (ran) => `<meta http-equiv="refresh" content="0;url=data:text/html,<script>${ran}</script>">` },
  "frame with an address": { page: (_, away) => `<iframe src="${away}"></iframe>` },
  "frame with data:": { page: (ran) => `<iframe src="data:text/html,<script>${ran}</script>"></iframe>` },
  "frame with a page inside": { page: (ran) => `<iframe srcdoc="<script>${ran}</script>"></iframe>` },
  "frame with javascript:": { page: (ran) => `<iframe src="javascript:${ran}"></iframe>` },
  "refresh in a frame": { page: (_, away) => `<iframe srcdoc="<meta http-equiv=refresh content='0;url=${away}'>"></iframe>` },
  frameset: { page: (_, away) => `<frameset cols="100%"><frame src="${away}"></frameset>` },
  object: { page: (_, away) => `<object type="text/html" data="${away}"></object>` },
  embed: { page: (_, away) => `<embed type="text/html" src="${away}">` },
};

export async function runHtmlPageFramesSmoke({ page, check, harnessBase }) {
  const { PICKER_SCRIPT, HTML_FRAME_BACK_SCRIPT, htmlFrameAloneScript } = await htmlFrameMainScripts();
  await page.route(`${ELSEWHERE}**`, (route) => route.fulfill({
    contentType: "text/html", body: `<script>${say(`RAN ${decodeURIComponent(new URL(route.request().url()).pathname.slice(1))}`)}</script>`,
  }));
  await page.goto(`${harnessBase}/harness-html-page-frames.html`);
  await page.waitForFunction(() => window.htmlFrames);
  const aloneScript = async () => {
    const frame = page.locator('[data-frame="covered"] iframe');
    return htmlFrameAloneScript(await frame.getAttribute("name"), await frame.boundingBox());
  };
  const said = () => page.evaluate(() => window.htmlFrames.said);
  const show = (pages) => page.evaluate((list) => window.htmlFrames.show(list), pages);
  const inFrame = (id) => page.frameLocator(`[data-frame="${id}"] iframe`);
  const clickIn = async (id) => {
    const box = await page.locator(`[data-frame="${id}"]`).boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  };

  // The same hostile page, without a policy of its own, in the preview's frame and in a plain one that may run scripts.
  const blobs = await page.evaluate((names) => Object.fromEntries(names.map((name) => [name, URL.createObjectURL(
    new Blob([`<script>top.postMessage('RAN ${name}','*')</script>`], { type: "text/html" }))])), ["blob: link", "guarded blob: link"]);
  const pageOf = (name, by) => attacks[name].page(say(`RAN ${by}`), ELSEWHERE + encodeURIComponent(by), blobs[by]);
  const names = Object.keys(attacks);
  await show(names.flatMap((name) => [
    { id: `guarded ${name}`, html: pageOf(name, `guarded ${name}`) },
    { id: name, html: pageOf(name, name), sandbox: `allow-scripts allow-forms ${attacks[name].sandbox ?? ""}` },
  ]));
  await page.waitForLoadState("load");
  await page.waitForTimeout(300);
  for (const name of names.filter((each) => attacks[each].click)) for (const id of [`guarded ${name}`, name]) await clickIn(id);
  const missing = async () => { const all = await said(); return names.filter((name) => !all.includes(`RAN ${name}`)); };
  await expect.poll(missing, { timeout: 10_000 }).toEqual([]).catch(() => {});
  const silent = await missing();
  check(`each of ${names.length} attacks works in a plain frame`, silent.length === 0, silent.join(", "));
  await page.waitForTimeout(500);
  const through = (await said()).filter((words) => words.startsWith("RAN guarded"));
  check("none of them runs anything in the frame of an HTML file", through.length === 0, through.join(", "));

  // A policy in the page binds that page only: the one a link leads to has none.
  const withPolicy = await page.evaluate(() => `<meta http-equiv="Content-Security-Policy" content="${window.htmlFrames.policy}">`);
  await show(["own policy", "guarded own policy"].map((id) => ({
    id, html: withPolicy + pageOf("script", `${id}, script`) + pageOf("link", id), ...(id.startsWith("guarded") ? {} : { sandbox: "allow-scripts" }),
  })));
  await inFrame("own policy").locator("a").waitFor();
  await clickIn("own policy");
  await clickIn("guarded own policy");
  await expect.poll(said).toContain("RAN own policy");
  await page.waitForTimeout(300);
  const policy = await said();
  check("a page's own policy does not hold for the page a link leads to; the frame's does",
    !policy.some((words) => /RAN .*own policy, script|RAN guarded/.test(words)), policy.at(-1));

  // A new document from a live edit is bound from its first byte, although it carries no policy.
  const edited = (by) => pageOf("script", `${by}, script`) + pageOf("onerror", `${by}, onerror`) + pageOf("onclick", `${by}, onclick`);
  const frames = (html) => [{ id: "guarded edit", html: html("guarded edit") }, { id: "edit", html: html("edit"), sandbox: "allow-scripts" }];
  await show(frames(() => `${withPolicy}<p>first</p>`));
  await inFrame("guarded edit").locator("p").waitFor();
  const frameNode = await page.locator('[data-frame="guarded edit"] iframe').elementHandle();
  await show(frames(edited));
  await inFrame("guarded edit").locator("b").waitFor();
  await inFrame("edit").locator("b").waitFor();
  await clickIn("guarded edit");
  await clickIn("edit");
  await expect.poll(async () => (await said()).filter((words) => words.startsWith("RAN edit")).length).toBe(3);
  await page.waitForTimeout(300);
  check("a live edit without a policy still runs nothing, in the same frame",
    !(await said()).some((words) => words.startsWith("RAN guarded")) && await frameNode.evaluate((node) => node.isConnected));

  // Only Zeros' own picker runs, and only for as long as it is asked to.
  await show([{ id: "picked", html: `<style>body{margin:0}</style>${pageOf("script", "picked, script")}
    <h1 style="margin:0;height:30px" onclick="${say("RAN picked, onclick")}">Plans</h1>
    <a id="js" style="display:block;height:30px" href="javascript:${say("RAN picked, link")}">x</a>
    <form action="${ELSEWHERE}picked"><button style="height:30px">x</button></form>` }]);
  await inFrame("picked").locator("h1").waitFor();
  const target = await (await page.locator('[data-frame="picked"] iframe').elementHandle()).contentFrame();
  const press = async () => { for (const each of ["h1", "a", "button"]) await target.locator(each).click({ force: true }); };
  const before = await target.evaluate(() => document.documentElement.outerHTML);
  await press();
  await target.evaluate(PICKER_SCRIPT);
  const post = (type) => page.evaluate((kind) => window.htmlFrames.post("picked", { type: `zeros:picker:${kind}` }), type);
  await post("activate");
  const place = await page.locator('[data-frame="picked"]').boundingBox();
  const picks = () => page.evaluate(() => window.htmlFrames.picks);
  await expect.poll(async () => { await page.mouse.move(place.x + 40, place.y + 10); await page.mouse.click(place.x + 41, place.y + 12); return (await picks()).length; }).toBeGreaterThan(0);
  const [pick] = (await picks()).at(-1).picks;
  check("the picker works in the frame, and what it says passes as a page without an address",
    pick.tag === "h1" && pick.text === "Plans" && pick.href === "", JSON.stringify(pick));
  for (const y of [45, 75]) await page.mouse.click(place.x + 10, place.y + y);
  check("a link and a button are picked, not followed", await target.locator("form").count() === 1);
  await post("deactivate");
  await expect.poll(() => target.evaluate(() => document.documentElement.outerHTML.replace(/ style=""/g, ""))).toBe(before);
  await press();
  await page.waitForTimeout(300);
  const spoke = (await said()).filter((words) => words.startsWith("RAN picked"));
  check("the page's own script, onclick, link and form do nothing before, during and after", spoke.length === 0, spoke.join(", "));

  // A link within the page scrolls it. As it stands in the file, it would load the app into the frame.
  const long = `<a style="position:fixed;top:0;left:0;width:160px;height:40px" href="#there">x</a><p id="there" style="margin:900px 0">there</p>`;
  const cleaned = await page.evaluate((html) => window.htmlFrames.cleaned(html), long);
  await show([{ id: "within", html: cleaned }, { id: "as it stands", html: long, sandbox: "allow-scripts" }]);
  await inFrame("within").locator("a").click();
  await inFrame("as it stands").locator("a").click();
  const address = async (id) => (await (await page.locator(`[data-frame="${id}"] iframe`).elementHandle()).contentFrame()).url();
  await expect.poll(() => address("as it stands")).toMatch(/^http.*#there$/);
  const top = await inFrame("within").locator("p").evaluate((node) => Math.abs(node.getBoundingClientRect().top));
  check("a link within the page scrolls to its place and loads nothing", top < 60 && await address("within") === "about:srcdoc#there", `${top}`);

  // The clean-up takes every way out of a drawing as well, however it is written. Only a browser reads these names right.
  const drawing = await page.evaluate((html) => window.htmlFrames.cleaned(html), `<svg id="s">
    <a xlink:href="${ELSEWHERE}1"><text>a</text></a><a XLINK:HREF=" ${ELSEWHERE}2"><text>b</text></a><a href="${ELSEWHERE}3" xlink:href="#in"><text>c</text></a>
    <image xlink:href="${ELSEWHERE}4.png"/><image xlink:href="data:image/gif;base64,R0lGODlhAQABAAAAACw="/>
    <linearGradient id="g"/><linearGradient xlink:href="#g"/></svg><math><mi xlink:href="${ELSEWHERE}5">x</mi></math>`);
  const left = await page.evaluate((html) => [...new DOMParser().parseFromString(html, "text/html").querySelectorAll("*")]
    .flatMap((node) => [...node.attributes].filter(({ localName }) => /href$/i.test(localName)).map(({ value }) => `${node.localName} ${value.slice(0, 16)}`)), drawing);
  check("a drawing keeps its own references and pictures, and no address of a link", !drawing.includes("elsewhere")
    && left.join() === "a about:srcdoc#in,image data:image/gif;b,linearGradient #g", left.join());

  // Nothing of this shows: the page is drawn as in the frame without scripts it had before.
  const drawn = await page.evaluate((html) => window.htmlFrames.cleaned(html), `<style>body{background:linear-gradient(gold,teal);font:italic 14px serif}</style>
    <h2>Plans</h2><details open><summary>More</summary><button>Buy</button></details><noscript>No scripts</noscript>`);
  await show([{ id: "now", html: drawn }, { id: "before", html: drawn, sandbox: "" }]);
  for (const id of ["now", "before"]) await inFrame(id).locator("h2").waitFor();
  const [now, then] = [await page.locator('[data-frame="now"]').screenshot(), await page.locator('[data-frame="before"]').screenshot()];
  check("the page looks as it did", now.equals(then));

  // As in a browser: the page's own colour fills the frame, and a page without one is white.
  const colours = { body: "body{margin:40px;background:#fdf8f1}", "whole page": "html{background:#fdf8f1}", none: "", white: "html{background:#fff}" };
  await show(await page.evaluate((all) => Promise.all(Object.entries(all).map(async ([id, css]) => ({ id, html: await window.htmlFrames.cleaned(`<style>${css}</style>`) }))), colours));
  for (const id of Object.keys(colours)) await expect.poll(() => inFrame(id).locator("meta").count()).toBeGreaterThan(0);
  const [body, whole, none, white] = await Promise.all(Object.keys(colours).map((id) => page.locator(`[data-frame="${id}"]`).screenshot()));
  check("the page's own background fills the frame, and without one it is white", body.equals(whole) && none.equals(white) && !white.equals(whole));

  // A page that only says that it is dark: a browser gives it dark ground and light text. The same page that says so itself
  // looks the same, whatever the app's own colours are.
  const texts = { dark: "", "dark with light text": "color:#eee;" };
  const darkPages = Object.entries(texts).flatMap(([id, text]) => [[id, text], [`${id}, told`, `background:Canvas;color:CanvasText;${text}`]]);
  for (const app of ["light", "dark"]) {
    await page.evaluate((scheme) => { document.documentElement.style.colorScheme = scheme; }, app);
    await show(await page.evaluate((all) => Promise.all(all.map(async ([id, css]) => ({ id, html: await window.htmlFrames.cleaned(`<style>:root{color-scheme:dark;${css}}</style><p>Hello</p>`) }))), darkPages));
    for (const [id] of darkPages) await inFrame(id).locator("p").waitFor();
    const shots = Object.fromEntries(await Promise.all(darkPages.map(async ([id]) => [id, await page.locator(`[data-frame="${id}"]`).screenshot()])));
    check(`a dark page can be read in the ${app} app`, Object.keys(texts).every((id) => shots[id].equals(shots[`${id}, told`])));
  }
  await page.evaluate(() => { document.documentElement.style.colorScheme = ""; });

  // A picture shows the page alone, also under a note and a menu, and in a dialog.
  for (const dialog of [false, true]) {
    const where = dialog ? "in a dialog" : "in Files";
    await page.evaluate((inDialog) => window.htmlFrames.covered(inDialog, inDialog ? 2000 : 0), dialog);
    await page.locator("[data-note] textarea").fill("Half a sentence");
    await expect(page.locator("[data-note] textarea")).toBeFocused();
    await page.waitForTimeout(400);
    const clip = await page.locator('[data-frame="covered"]').boundingBox();
    const picture = (area = clip) => page.screenshot({ clip: area, animations: "allow", caret: "hide" });
    const outside = { x: 0, y: 0, width: 200, height: 36 };
    const [covered, around] = [await picture(), await picture(outside)];
    const script = await aloneScript();
    const started = Date.now();
    const box = await page.evaluate(script);
    console.log(`  html-page-frames: alone after ${Date.now() - started} ms ${where}`);
    const [alone, beside] = [await picture(), await picture(outside)];
    const focused = await page.locator("[data-note] textarea").evaluate((field) => field === document.activeElement);
    check(`the box of the picture is the visible frame, ${where}`, Math.abs(box.left - clip.x) < 1 && Math.abs(box.bottom - clip.y - clip.height) < 1, JSON.stringify(box));
    check(`what surrounds it stays, and so does the note's focus, ${where}`, beside.equals(around) && focused);
    const stayed = await page.evaluate(HTML_FRAME_BACK_SCRIPT);
    await page.waitForTimeout(100);
    check(`everything is back at once, ${where}`, stayed && (await picture()).equals(covered)
      && await page.locator("[data-html-frame-aside]").count() === 0);
    await page.evaluate(() => document.querySelectorAll("[data-note],[data-menu],[data-note] ~ div").forEach((node) => { node.style.display = "none"; }));
    check(`the note, the menu and the outline are not in the picture, ${where}`, (await picture()).equals(alone) && !alone.equals(covered));
  }
  // Something that comes over the page meanwhile spoils the picture, and nobody asking leaves nothing hidden.
  await page.evaluate(() => window.htmlFrames.covered(false));
  await page.evaluate(await aloneScript());
  await page.evaluate(() => { document.querySelector("[data-menu]").insertAdjacentHTML("afterend", '<i id="late" style="position:fixed;top:150px;left:150px;width:40px;height:40px;z-index:9999"></i>'); });
  check("a picture with something new over the page is told apart", await page.evaluate(HTML_FRAME_BACK_SCRIPT) === false);

  // What lies over the page without a position of its own steps aside as well.
  await page.evaluate(() => {
    const note = document.querySelector("[data-note]");
    document.querySelectorAll("[data-note] ~ div, [data-menu], #late").forEach((node) => node.remove());
    note.replaceWith(...["translate:0 -60px", "scale:1.01;margin-top:-60px", "rotate:1deg;margin-top:-60px", "filter:blur(1px);margin-top:-60px", "backdrop-filter:blur(1px);margin-top:-60px", "isolation:isolate;margin-top:-60px", "will-change:transform;margin-top:-60px", "perspective:9px;margin-top:-60px", "clip-path:inset(1px);margin-top:-60px", "contain:paint;margin-top:-60px"]
      .map((style) => { const over = document.createElement("div"); over.style.cssText = `${style};width:300px;height:40px;background:red`; over.dataset.over = ""; return over; }));
  });
  const over = page.locator("[data-over]");
  const total = await over.count();
  await page.evaluate(await aloneScript());
  const aside = await page.locator("[data-over][data-html-frame-aside]").count();
  await page.evaluate(HTML_FRAME_BACK_SCRIPT);
  check("so does what is lifted by an effect", aside === total && total === 10, `${aside} of ${total}`);
}
