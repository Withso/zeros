import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { createLiveBlocks, type DrawNode } from "../local-links/live-blocks";

setFlagsFromString("--expose_gc");
const collect = runInNewContext("gc") as () => void;
const heap = () => { collect(); collect(); return process.memoryUsage().heapUsed / 1_048_576; };

const draw: DrawNode = (node, key) => `${key}:${"tagName" in node ? node.tagName : "text"}`;

describe("the blocks of an answer that is still written", () => {
  it("keeps little of an answer in many short paragraphs", () => {
    const read = createLiveBlocks();
    const paragraph = (index: number) => `<p>Paragraph ${index} says a few short words, <code>src/file-${index}.ts</code> among them.</p>\n`;
    let html = "";
    const before = heap();
    for (let index = 0; index < 1_000; index++) {
      html += paragraph(index);
      // As the page gets it: one text, not the pieces it was made of.
      html = JSON.parse(JSON.stringify(html)) as string;
      read(html, draw, { live: true, writing: true });
    }
    const kept = heap() - before;
    // The answer itself is 0.1 MiB.
    expect(html.length).toBeGreaterThan(80_000);
    expect(kept).toBeLessThan(1);
    expect(read(html, draw, { live: true, writing: true })).toHaveLength(2_000);
  });

  it("draws a finished block once", () => {
    const read = createLiveBlocks();
    const drawn: number[] = [];
    const count: DrawNode = (node, key) => { drawn.push(key); return draw(node, key); };
    const write = (html: string, writing = true) => { drawn.length = 0; read(html, count, { live: true, writing }); return [...drawn]; };
    expect(write("<p>One</p>\n<p>Two</p>\n")).toEqual([0, 1, 2, 3]);
    expect(write("<p>One</p>\n<p>Two, more</p>\n")).toEqual([1, 2, 3]);
    expect(write("<p>One</p>\n<p>Two, more</p>\n<p>Three</p>\n")).toEqual([1, 2, 3, 4, 5]);
    // Only the block before the last, and the words around them, are looked at again.
    expect(write("<p>One</p>\n<p>Two, more</p>\n<p>Three</p>\n<p>Four</p>")).toEqual([3, 4, 5, 6]);
    expect(write("<p>Other</p>\n<p>Two, more</p>\n<p>Three</p>\n<p>Four</p>")).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});
