import { DesignFrameDraft, type DesignFrameEdit, type DesignPlace } from "@zeros/design-runtime/agent-change";
import { designFrameLayers } from "@zeros/design-runtime/agent-look";
import { DESIGN_TOOL_ERRORS } from "@zeros/design-runtime/agent-tools";
import { expect, it } from "vitest";

const FILE = "landing/home.html";
const page = (body: string, head = "") => `<!doctype html>\n<html><head>${head}</head>\n<body>${body}</body></html>\n`;
const HOME = page(`
<main data-oid="root">
  <section data-oid="hero" data-name="Hero">
    <h1 data-oid="title" style="color: red; margin: 0">Build today</h1>
    <p data-oid="lead">Fast.</p>
  </section>
  <ul data-oid="list">
    <li data-oid="one">One</li>
    <li data-oid="two">Two</li>
  </ul>
</main>
`);

const at = (layer?: string, file = FILE): DesignPlace => ({ file, ...(layer === undefined ? {} : { layer }) });
const draft = (source = HOME) => new DesignFrameDraft(new Map([[FILE, source]]));
const edited = (source: string, layer: string | undefined, edit: DesignFrameEdit) => {
  const change = draft(source);
  change.edit(at(layer), edit);
  return change.source(FILE);
};
const refused = (change: DesignFrameDraft, layer: string | undefined, edit: DesignFrameEdit) => {
  try {
    change.edit(at(layer), edit);
  } catch (error) {
    const { code, message } = error as { code?: string; message: string };
    return { code, message };
  }
  return null;
};
const body = (source: string) => /<body>([\s\S]*)<\/body>/.exec(source)![1]!;

it("changes styles, words, attributes and the name of a layer, and nothing else in the file", () => {
  const change = draft();
  change.edit(at("title"), { styles: { color: "blue", padding: "4px", margin: null }, text: "Build <now>", attributes: { class: "big" }, name: "Heading" });
  const line = change.source(FILE).split("\n").find(line => line.includes("<h1"))!;
  expect(line).toContain("Build &lt;now&gt;</h1>");
  expect(line).toContain('class="big"');
  expect(line).toContain("color: blue;");
  expect(line).toMatch(/padding: ?4px/);
  expect(line).not.toContain("margin");
  expect(change.source(FILE).split("\n").filter(line => !line.includes("<h1"))).toEqual(HOME.split("\n").filter(line => !line.includes("<h1")));
  expect(change.touched()).toEqual([{ file: FILE, layer: "title", kind: "changed", name: "Heading" }]);
});

it("puts HTML before, after and at both ends of a layer, on lines of its own", () => {
  const html = '<a data-oid="new">Go</a>';
  const lines = (layer: string, side: "start" | "end" | "before" | "after") => edited(HOME, layer, { insert: { html, at: side } }).split("\n");
  const near = (source: string[]) => { const index = source.findIndex(line => line.includes('"new"')); return source.slice(index - 1, index + 2); };
  expect(near(lines("lead", "before"))).toEqual(['    <h1 data-oid="title" style="color: red; margin: 0">Build today</h1>', `    ${html}`, '    <p data-oid="lead">Fast.</p>']);
  expect(near(lines("lead", "after"))).toEqual(['    <p data-oid="lead">Fast.</p>', `    ${html}`, "  </section>"]);
  expect(near(lines("hero", "start"))).toEqual(['  <section data-oid="hero" data-name="Hero">', `    ${html}`, '    <h1 data-oid="title" style="color: red; margin: 0">Build today</h1>']);
  expect(near(lines("hero", "end"))).toEqual(['    <p data-oid="lead">Fast.</p>', `    ${html}`, "  </section>"]);
  expect(body(edited(page('<p data-oid="a">A <b data-oid="b">b</b></p>'), "b", { insert: { html, at: "before" } }))).toBe(`<p data-oid="a">A ${html}<b data-oid="b">b</b></p>`);
});

it("saves an id for what it adds, and never takes one that another layer has", () => {
  const change = draft();
  change.edit(at("hero"), { insert: { html: '<div data-oid="title"><i>x</i></div><p data-oid="note">N</p>', at: "end" } });
  const [first, second] = change.touched();
  expect(second).toEqual({ file: FILE, layer: "note", kind: "created", name: "N" });
  expect(first).toMatchObject({ kind: "created", name: "div" });
  expect(first!.layer).not.toBe("title");
  expect(change.source(FILE)).toContain(`<div data-oid="${first!.layer}"><i>x</i></div>`);
  expect(change.source(FILE)).toContain('<h1 data-oid="title"');
  // What this change adds can be changed by it, too.
  change.edit(at("note"), { text: "Later" });
  expect(change.source(FILE)).toContain('<p data-oid="note">Later</p>');
  expect(change.touched().map(({ layer, kind }) => [layer, kind])).toEqual([[first!.layer, "created"], ["note", "created"]]);
});

it("replaces what is inside a layer, and may use the ids that were in there", () => {
  const change = draft();
  change.edit(at("hero"), { html: '<h2 data-oid="title">New</h2><p data-oid="one">P</p>' });
  expect(change.source(FILE)).toContain('<section data-oid="hero" data-name="Hero"><h2 data-oid="title">New</h2><p');
  expect(change.source(FILE)).not.toContain('<p data-oid="one"');
  expect(change.touched()).toEqual([{ file: FILE, layer: "hero", kind: "changed", name: "Hero" }]);
  change.edit(at("title"), { text: "Newer" });
  expect(change.source(FILE)).toContain('<h2 data-oid="title">Newer</h2>');
  expect(refused(change, "lead", { text: "x" })).toEqual({ code: "not_found", message: "Something else in this change took it away." });
});

it("moves a layer inside its frame, and leaves the file alone when it is there already", () => {
  const list = (source: string) => designFrameLayers(source).filter(({ key }) => ["one", "two", "lead"].includes(key)).map(({ key }) => key);
  const change = draft();
  change.edit(at("two"), { move: { to: at("one"), at: "before" } });
  expect(change.source(FILE)).toContain('  <ul data-oid="list">\n    <li data-oid="two">Two</li>\n    <li data-oid="one">One</li>\n  </ul>');
  change.edit(at("lead"), { move: { to: at("list"), at: "after" } });
  expect(change.source(FILE)).toContain('  </ul>\n  <p data-oid="lead">Fast.</p>\n</main>');
  expect(list(change.source(FILE))).toEqual(["two", "one", "lead"]);
  expect(change.touched().map(({ layer, kind }) => [layer, kind])).toEqual([["two", "moved"], ["lead", "moved"]]);
  const same = draft();
  same.edit(at("two"), { move: { to: at("list"), at: "end" } });
  same.edit(at("one"), { move: { to: at("two"), at: "before" } });
  expect(same.source(FILE)).toBe(HOME);
  expect(same.touched()).toEqual([]);
  expect(refused(same, "hero", { move: { to: at("title"), at: "after" } })?.code).toBe("invalid");
});

it("moves a layer into another frame with its ids, its styles and its pictures", () => {
  const other = "shop/cart.html";
  const from = page('\n<div data-oid="box">\n  <img data-oid="photo" src="../assets/a.png">\n  <b>free</b>\n</div>\n', '<link rel="stylesheet" href="../tokens.css"><style>.x { color: red }</style>');
  const to = page('\n<main data-oid="root">\n  <p data-oid="photo">P</p>\n</main>\n', '<link rel="stylesheet" href="../tokens.css">');
  const change = new DesignFrameDraft(new Map([[FILE, from], [other, to]]));
  change.edit(at("box"), { move: { to: at("root", other), at: "end" } });
  expect(body(change.source(FILE)).trim()).toBe("");
  const moved = change.source(other);
  expect(moved).toContain('<div data-oid="box">');
  expect(moved).toContain('src="../assets/a.png"');
  expect(moved.match(/data-oid="photo"/g)).toHaveLength(1);
  expect(moved).toContain("<style>.x { color: red }</style>");
  expect(moved.match(/tokens\.css/g)).toHaveLength(1);
  expect(change.touched()).toEqual([{ file: other, layer: "box", kind: "moved", was: at("box"), name: "div" }]);
  // Taken away after that, it is gone from where it was.
  change.edit(at("box", other), { remove: true });
  expect(change.touched()).toEqual([{ ...at("box"), kind: "removed", name: "div" }]);
});

it("says that a layer is gone from its frame when it went away in the other one", () => {
  const other = "landing/about.html";
  const change = new DesignFrameDraft(new Map([[FILE, HOME], [other, page('<main data-oid="far"></main>')]]));
  change.edit(at("lead"), { move: { to: at("far", other), at: "end" } });
  change.edit(at("far", other), { html: "<p data-oid=\"new\">New</p>" });
  expect(change.touched()).toContainEqual({ file: FILE, layer: "lead", kind: "removed", name: "Fast." });
});

it("removes a layer with its line, and forgets one that it added itself", () => {
  const change = draft();
  change.edit(at("lead"), { remove: true });
  change.edit(at("list"), { insert: { html: '<li data-oid="three">Three</li>', at: "end" } });
  change.edit(at("three"), { remove: true });
  expect(change.source(FILE)).toBe(HOME.replace('    <p data-oid="lead">Fast.</p>\n', ""));
  expect(change.touched()).toEqual([{ file: FILE, layer: "lead", kind: "removed", name: "Fast." }]);
  change.edit(at("one"), { text: "1" });
  change.edit(at("list"), { remove: true });
  expect(change.touched().map(({ layer }) => layer)).toEqual(["lead", "list"]);
});

it("finds a layer without an id, or with one that is there twice, by the address a look gave it", () => {
  const source = page('<div><p>A</p><p>B</p></div><i data-oid="same">1</i><i data-oid="same">2</i>');
  const [, , second, , twin] = designFrameLayers(source).map(({ key }) => key);
  const change = draft(source);
  // Adding a layer in front moves the others. Their addresses still mean them.
  change.edit(at(), { insert: { html: "<header>H</header>", at: "start" } });
  change.edit(at(second!), { text: "B2" });
  change.edit(at("same"), { text: "one" });
  change.edit(at(twin!), { text: "two" });
  expect(body(change.source(FILE)).replace(/ data-oid="[^"]*"/g, "")).toBe("<header>H</header><div><p>A</p><p>B2</p></div><i>one</i><i>two</i>");
  const layers = designFrameLayers(change.source(FILE));
  expect(new Set(layers.map(({ renderId }) => renderId)).size).toBe(layers.length);
  expect(change.touched().map(({ kind }) => kind)).toEqual(["created", "changed", "changed", "changed"]);
  expect(change.touched()[3]).toMatchObject({ was: at(twin!), name: "two" });
});

it("leaves a layer alone whose id is also inside one that is replaced, removed or moved", () => {
  const source = page('<main data-oid="root"><div data-oid="box"><p data-oid="same">In</p></div><p data-oid="same">Out</p></main>');
  const edits: DesignFrameEdit[] = [{ html: "<b>New</b>" }, { remove: true }, { move: { to: at("root"), at: "end" } }];
  for (const edit of edits) {
    const change = draft(source);
    change.edit(at("box"), edit);
    const layers = designFrameLayers(change.source(FILE)).filter(({ element }) => element.tagName === "p");
    expect(layers.map(({ element }) => (element.childNodes[0] as { value: string }).value)).toEqual("move" in edit ? ["Out", "In"] : ["Out"]);
    expect(new Set(layers.map(({ renderId }) => renderId)).size).toBe(layers.length);
    expect(change.touched().map(({ layer }) => layer)).not.toContain(layers.find(({ element }) => (element.childNodes[0] as { value: string }).value === "Out")!.key);
  }
});

it("changes a frame's own page: its styles, what is in it, or all of it", () => {
  const change = draft();
  change.edit(at(), { styles: { background: "black" }, insert: { html: '<footer data-oid="foot">F</footer>', at: "end" } });
  expect(change.source(FILE)).toMatch(/<body style="background: ?black;">/);
  expect(change.source(FILE)).toContain('</main>\n<footer data-oid="foot">F</footer>\n</body>');
  expect(change.touched()).toEqual([{ file: FILE, kind: "changed" }, { file: FILE, layer: "foot", kind: "created", name: "F" }]);
  const whole = page('<p data-oid="title">All new</p>');
  expect(edited(HOME, undefined, { html: whole })).toBe(whole);
  expect(body(edited(HOME, undefined, { html: "<p data-oid=\"p\">P</p>" }))).toBe('<p data-oid="p">P</p>');
  expect(refused(draft(), undefined, { text: "x" })?.code).toBe("invalid");
  expect(refused(draft(), undefined, { insert: { html: "<p>x</p>", at: "before" } })?.code).toBe("invalid");
});

it("refuses HTML that is broken, unsafe or would move other layers, and then changes nothing", () => {
  const change = draft();
  for (const html of ["<div>", "</section><p>x</p>", "</section>", "<script>1</script>", "<img src=https://a.example/b.png>", "<body><p>x</p></body>", "<p onclick=x>x</p>"])
    expect(refused(change, "hero", { styles: { color: "red" }, insert: { html, at: "start" } }), html).toMatchObject({ code: "invalid" });
  for (const [layer, html] of [["hero", "</section>words"], ["root", "<style>.a {}"], [undefined, "</body>words"], ["root", "<svg><g></svg>"]] as const)
    expect(refused(change, layer, { insert: { html, at: "end" } }), html).toMatchObject({ code: "invalid" });
  expect(refused(change, "lead", { insert: { html: "<div>x</div>", at: "end" } })?.code).toBe("invalid");
  expect(refused(change, "root", { text: "x" })?.message).toContain("element children");
  expect(refused(change, "title", { styles: { background: "url(https://a.example/b.png)" } })?.code).toBe("invalid");
  expect(refused(change, "gone", { text: "x" })).toEqual({ code: "not_found", message: DESIGN_TOOL_ERRORS.not_found });
  expect(refused(change, "::zeros-part:hero:label", { text: "x" })).toEqual({ code: "not_allowed", message: DESIGN_TOOL_ERRORS.not_allowed });
  expect(change.source(FILE)).toBe(HOME);
  expect(change.touched()).toEqual([]);
});

it("names the tags that a browser would leave out or make up, and every problem at once", () => {
  const change = draft();
  const says = (html: string, edit: DesignFrameEdit = { insert: { html, at: "end" } }) => refused(change, "hero", edit)?.message;
  expect(says("<p>x</p><tr><td>1</td></tr>")).toBe("<tr> does not fit there: a browser would leave it out.");
  expect(says("words</p>")).toBe("</p> closes nothing here.");
  expect(says("<script>1</script><p onclick=x>x</p><p onclick=y>y</p>")).toBe("Active design element is not allowed: <script>. Event handler attributes are not allowed: onclick.");
  expect(says("", { attributes: { "data-zd-instance": "x" } })).toBe("Zeros sets data-zd-instance itself.");
  expect(change.source(FILE)).toBe(HOME);
  expect(edited(HOME, "hero", { html: "<table><tr><td>1</td></tr></table><p>One<p>Two" })).toContain(">Two");
});

it("keeps edits of tags and words that come between others, also when one is refused", () => {
  const change = draft();
  change.edit(at("title"), { styles: { color: "blue" } });
  change.edit(at("title"), { text: "One" });
  change.edit(at("title"), { insert: { html: '<b data-oid="b">!</b>', at: "end" } });
  change.edit(at("b"), { attributes: { class: "mark" } });
  change.edit(at("lead"), { text: "Two" });
  expect(refused(change, "lead", { attributes: { class: "lost" }, name: "Lost", insert: { html: "<div>", at: "after" } })?.code).toBe("invalid");
  change.edit(at("lead"), { name: "Lead" });
  change.edit(at("title"), { attributes: { class: "late" } });
  const source = change.source(FILE);
  expect(source).toMatch(/<h1 data-oid="title" style="color: blue; margin: 0"[^>]* class="late">One<b data-oid="b" class="mark">!<\/b><\/h1>/);
  expect(source).toContain('<p data-oid="lead" data-name="Lead">Two</p>');
  expect(source).not.toMatch(/lost/i);
  expect(change.source(FILE)).toBe(source);
});

it("says so when an edit needs something that did not land", () => {
  const change = draft();
  expect(refused(change, "hero", { insert: { html: '<p data-oid="cta"><script>1</script></p>', at: "end" } })?.code).toBe("invalid");
  expect(refused(change, "cta", { text: "x" })).toEqual({ code: "needs_skipped", message: DESIGN_TOOL_ERRORS.needs_skipped });
});

it("edits the rule that is this layer's own, and says when it cannot take a value away", () => {
  const source = page('<p data-oid="a" class="lead">A</p>', '<style>[data-oid="a"] { color: red } main [data-oid="a"] { gap: 1px } .lead { padding: 4px }</style>');
  expect(edited(source, "a", { styles: { color: "blue" } })).toBe(source.replace("red", "blue"));
  expect(refused(draft(source), "a", { styles: { padding: null } })?.message).toContain("not set on the layer itself");
  expect(refused(draft(source), "a", { styles: { gap: null } })?.message).toContain("gap comes from more than this layer's own styles");
});

it("takes the parts of a drawing", () => {
  const source = page('<svg data-oid="icon" viewBox="0 0 8 8"><g data-oid="g"></g></svg>');
  expect(body(edited(source, "g", { insert: { html: '<path data-oid="line" d="M0 0h8"/>', at: "end" } }))).toBe('<svg data-oid="icon" viewBox="0 0 8 8"><g data-oid="g"><path data-oid="line" d="M0 0h8"/></g></svg>');
});

it("adds a frame, and lets the same change fill it", () => {
  const change = draft(), made = "landing/new.html";
  const refusedFrame = () => { try { change.create(made, page(""), "<div>"); } catch (error) { return (error as { code?: string }).code; } return null; };
  expect(refusedFrame()).toBe("invalid");
  expect(() => change.source(made)).toThrow();
  change.create(made, page("\n"), '<main data-oid="shell"><p>Words</p></main>');
  change.edit(at("title"), { move: { to: at("shell", made), at: "start" } });
  change.edit(at("shell", made), { insert: { html: '<a data-oid="more">More</a>', at: "end" } });
  change.edit(at("more", made), { text: "Less" });
  expect(body(change.source(made))).toMatch(/<main data-oid="shell"><h1 data-oid="title"[^>]*>Build today<\/h1><p[^>]*>Words<\/p><a data-oid="more">Less<\/a><\/main>/);
  // The new frame speaks for what is in it. What came from elsewhere is news of its own.
  expect(change.touched()).toEqual([{ file: made, kind: "created" }, { ...at("title", made), was: at("title"), kind: "moved", name: "Build today" }]);
  expect(change.changed().map(({ file, before }) => [file, before])).toEqual([[FILE, HOME], [made, null]]);
});

it("gives a frame another file, and takes frames away with what is in them", () => {
  const about = "landing/about.html", story = "story/about.html", made = "landing/new.html";
  const change = new DesignFrameDraft(new Map([[FILE, HOME], [about, page('<img data-oid="pic" src="pic.png">')]]));
  expect(() => change.together(() => { change.rename(about, story); throw new Error("No."); })).toThrow("No.");
  expect([change.fileNow(about), change.touched(), change.changed()]).toEqual([about, [], []]);
  // Everything goes on by the file it had.
  change.rename(about, story);
  change.edit(at("pic", about), { attributes: { alt: "Us" } });
  change.edit(at("title"), { move: { to: at(undefined, about), at: "end" } });
  expect(change.fileBefore(story)).toBe(about);
  expect(change.touched()).toEqual([
    { file: story, was: { file: about }, kind: "moved" },
    { ...at("pic", story), was: at("pic", about), kind: "changed", name: "img" },
    { ...at("title", story), was: at("title"), kind: "moved", name: "Build today" }]);
  expect(change.changed()[1]).toMatchObject({ file: about, to: story, after: expect.stringContaining('src="../landing/pic.png"') });
  change.create(made, page(""), "<p>New</p>");
  change.removeFrame(made, "New");
  change.removeFrame(about, "About us");
  expect(change.touched()).toEqual([{ ...at("title"), kind: "removed", name: "Build today" }, { file: about, kind: "removed", name: "About us" }]);
  expect(change.changed().map(({ file, after }) => [file, after === null])).toEqual([[FILE, false], [about, true]]);
  expect(refused(change, "title", { text: "x" })).toEqual({ code: "not_found", message: expect.stringContaining("took it away") });
  expect([change.frames, change.removed(about), change.removed("landing/other.html")]).toEqual([[FILE], true, false]);
});
