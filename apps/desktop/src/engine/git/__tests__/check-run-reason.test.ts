import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CHECK_REASON_MAX_LENGTH, checkRunAnnotationsReason, checkRunReason } from "../../../../shared/check-run-reason";

describe("check run reason", () => {
  it.each(["failure", "cancelled", "timed_out", "startup_failure"])("explains a %s run", (conclusion) => {
    expect(checkRunReason(conclusion, { title: "Job failed", summary: null })).toBe("Job failed");
  });

  it.each(["success", "neutral", "skipped", "action_required", null, undefined])("gives no reason for %s", (conclusion) => {
    expect(checkRunReason(conclusion, { title: "Job failed", summary: "Details" })).toBeUndefined();
  });

  it("gives no reason without output text", () => {
    expect(checkRunReason("failure", null)).toBeUndefined();
    expect(checkRunReason("failure", { title: " ", summary: "<!-- only a comment -->" })).toBeUndefined();
  });

  it("turns Markdown and HTML into one line of text under the title", () => {
    const summary = [
      "<!-- metadata -->",
      "## Result",
      "",
      "> **Billing** issue: see [settings](https://github.com/settings/billing) &amp; retry.",
      "",
      "| Step | Status |",
      "| --- | :---: |",
      "| `setup` | <b>failed</b> |",
      "",
      "---",
      "```",
      "exit 1",
      "```",
      "1. src/**/*.ts in __tests__/a.test.ts",
    ].join("\n");
    expect(checkRunReason("failure", { title: "Build *failed*", summary })).toBe(
      "Build failed\nResult Billing issue: see settings & retry. Step Status setup failed exit 1 src/**/*.ts in __tests__/a.test.ts",
    );
  });

  it("leaves no angle bracket, so no tag, from nested or entity-encoded markup", () => {
    const reason = checkRunReason("failure", { title: "<scr<script>ipt>x", summary: "&lt;b&gt;bold&lt;/b&gt; 1 &lt; 2 &amp;amp;" });
    expect(reason).toBe("scr iptx\nbold 1 2 &amp;");
    expect(reason).not.toMatch(/[<>]/);
  });

  it("drops a long tag's attributes, including one cut off at the end", () => {
    const image = `<img alt="chart" src="data:image/png;base64,${"A".repeat(2_000)}">`;
    expect(checkRunReason("failure", { title: `Coverage ${image} dropped`, summary: `See <a href="https://example.test/${"b".repeat(600)}` }))
      .toBe("Coverage dropped\nSee");
  });

  it("decodes numeric entities and drops invalid ones", () => {
    expect(checkRunReason("failure", { title: `it&#39;s &#${0x2713}; &#x1F680; &#0; &#xD800; &#x110000;`, summary: null }))
      .toBe("it's \u2713 \u{1F680}");
  });

  it("never cuts a surrogate pair in half", () => {
    const reason = checkRunReason("failure", { title: null, summary: `${"a".repeat(498)}\u{1F680}${"b".repeat(10)}` })!;
    expect(reason).toBe(`${"a".repeat(498)}…`);
    expect(reason).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("does not repeat a summary that only restates the title", () => {
    expect(checkRunReason("failure", { title: "Out of minutes", summary: "**Out of minutes**" })).toBe("Out of minutes");
  });

  it("bounds a long reason at a word", () => {
    const reason = checkRunReason("failure", { title: null, summary: "word ".repeat(400) });
    expect(reason!.length).toBeLessThanOrEqual(CHECK_REASON_MAX_LENGTH);
    expect(reason!.endsWith("word…")).toBe(true);
  });

  it("matches the control plane's copy, which cloud workspaces read through", () => {
    const body = (path: string) => {
      const text = readFileSync(resolve(__dirname, path), "utf8").replace(/^export /gm, "");
      const start = text.indexOf("/** Conclusions whose"), end = text.indexOf("\n}\n", text.indexOf("function checkRunAnnotationsReason("));
      expect(start).toBeGreaterThanOrEqual(0);
      return text.slice(start, end);
    };
    expect(body("../../../../../control-plane/src/cloud/github-api.ts")).toBe(body("../../../../shared/check-run-reason.ts"));
  });

  describe("from annotations", () => {
    it("puts failures first, then warnings and notices, one per line", () => {
      expect(checkRunAnnotationsReason([
        { annotation_level: "notice", title: null, message: "Cache restored" },
        { annotation_level: "warning", title: null, message: "Node 16 is deprecated" },
        { annotation_level: "failure", title: null, message: "Process completed with exit code 1." },
      ])).toBe("Process completed with exit code 1.\nNode 16 is deprecated\nCache restored");
    });

    it("keeps GitHub's order within a level and drops repeats after cleaning", () => {
      expect(checkRunAnnotationsReason([
        { annotation_level: "failure", title: null, message: "**Tests** failed" },
        { annotation_level: "failure", title: null, message: "Process completed with exit code 1." },
        { annotation_level: "failure", title: null, message: "Tests failed" },
        { annotation_level: "warning", title: null, message: "Process completed with exit code 1." },
      ])).toBe("Tests failed\nProcess completed with exit code 1.");
    });

    it("cleans Markdown and HTML and falls back to the title", () => {
      expect(checkRunAnnotationsReason([
        { annotation_level: "failure", title: "Billing", message: " " },
        { annotation_level: "failure", title: "ignored", message: "See <a href=\"https://example.test\">settings</a> &amp; retry" },
      ])).toBe("Billing\nSee settings & retry");
    });

    it("gives nothing for no text", () => {
      expect(checkRunAnnotationsReason([])).toBeUndefined();
      expect(checkRunAnnotationsReason([{ annotation_level: "failure", title: null, message: "<!-- x -->" }])).toBeUndefined();
    });

    it("bounds many messages at the reason limit", () => {
      const reason = checkRunAnnotationsReason(Array.from({ length: 20 }, (_, index) =>
        ({ annotation_level: "failure", title: null, message: `${index} ${"word ".repeat(20)}` })))!;
      expect(reason.length).toBeLessThanOrEqual(CHECK_REASON_MAX_LENGTH);
      expect(reason.endsWith("…")).toBe(true);
    });
  });
});
