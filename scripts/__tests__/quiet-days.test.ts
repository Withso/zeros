import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { load } from "js-yaml";
import { quietDaysRefusal, readQuietDays } from "../ci/quiet-days.mjs";

const text = (from: unknown, until: unknown, more = {}) => JSON.stringify({ from, until, ...more });
const FROM = "2027-01-01T06:00:00Z", UNTIL = "2027-01-03T18:00:00Z", at = (time: string) => Date.parse(time);

describe("the quiet days before a release", () => {
  it("keeps everything but a repair out from the first moment to the last, and nothing before or after", () => {
    const days = readQuietDays(text(FROM, UNTIL)), ask = (time: string, ...labels: string[]) => quietDaysRefusal(days, labels, at(time));
    expect([ask("2027-01-01T05:59:59Z"), ask(UNTIL), ask("2027-02-01T00:00:00Z")]).toEqual([null, null, null]);
    expect(ask(FROM)).toBe("`main` takes only repairs for the release until 2027-01-03 18:00 UTC. Leave this one open, it goes in right after. A repair for the release gets the label \"release-repair\".");
    expect(ask("2027-01-03T17:59:59Z", "waits-for-release")).toMatch(/^`main` takes only repairs/);
    expect(ask("2027-01-02T12:00:00Z", "bug", "release-repair")).toBeNull();
    expect(quietDaysRefusal(readQuietDays(text(null, null)), [], at("2027-01-02T12:00:00Z"))).toBeNull();
  });

  it.each([
    ["one of the two is missing", text(FROM, null)], ["the end comes first", text(UNTIL, FROM)], ["they last too long", text(FROM, "2027-02-01T00:00:00Z")],
    ["a day without a time", text("2027-01-01", UNTIL)], ["a time of no zone", text("2027-01-01T06:00:00", UNTIL)], ["a day that doesn't exist", text("2027-13-01T06:00:00Z", UNTIL)],
    ["another field", text(FROM, UNTIL, { note: "x" })], ["no JSON", "{ from: "],
  ])("takes no file in which %s", (_what, broken) => { expect(() => readQuietDays(broken)).toThrow(); });

  it("has a file in this repository that can be read", () => {
    expect(() => readQuietDays(readFileSync(new URL("../ci/quiet-days.json", import.meta.url), "utf8"))).not.toThrow();
  });

  it("fails the check within them, passes a repair, and is stopped by no broken file", () => {
    const folder = mkdtempSync(join(tmpdir(), "zeros-quiet-days-"));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
    cpSync(new URL("../ci/quiet-days.mjs", import.meta.url), join(folder, "quiet-days.mjs"));
    const run = (file: string, ...labels: string[]) => {
      writeFileSync(join(folder, "quiet-days.json"), file);
      const { status, stdout } = spawnSync(process.execPath, [join(folder, "quiet-days.mjs"), "--labels", JSON.stringify(labels)], { encoding: "utf8" });
      return [status, stdout.trim().split("::").at(1) ?? stdout.trim()];
    };
    const stamp = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString().replace(/\.\d+Z$/, "Z"), now = text(stamp(-1), stamp(1));
    expect([run(now), run(now, "release-repair"), run(text(null, null)), run("{")]).toEqual([
      [1, "error title=Quiet days"], [0, "This one may be merged in the quiet days."], [0, "No quiet days."], [0, "warning title=Quiet days"],
    ]);
  });

  it("asks for `main`'s own days and the labels of this moment, also when a label comes or goes", () => {
    const workflow = load(readFileSync(new URL("../../.github/workflows/pr-rules.yml", import.meta.url), "utf8")) as any;
    expect(workflow.on.pull_request.types).toEqual(expect.arrayContaining(["opened", "synchronize", "labeled", "unlabeled"]));
    const steps = workflow.jobs["pr-rules"].steps as any[], days = steps.find(step => step.name === "The quiet days before a release");
    const main = steps.find(step => step.with?.path === "main");
    expect(main.with.ref).toBe("main");
    expect(days.run).toContain("node main/scripts/ci/quiet-days.mjs");
    // A run that is repeated keeps the labels of its first event, so they are read anew.
    expect(days.run).toContain('gh api "repos/$REPOSITORY/pulls/$NUMBER"');
    expect(execFileSync("sh", ["-n", "-c", days.run]).toString()).toBe("");
  });
});
