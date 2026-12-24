import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { rememberPreview, withLastPreview } from "../../../cli-last-preview";

const preview = "zd-1234abcd/12345678abcd", other = "zd-7/abcdef012345";
const workspace = "4d1f2f0c-1111-4222-8333-444455556666";

function setup(saved: string | null = preview, status: number | "gone" = 401) {
  const home = mkdtempSync(join(realpathSync.native(tmpdir()), "last-preview-")), root = join(home, ".zeros-cli-dev");
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(root, { mode: 0o700 });
  if (saved !== null) rememberPreview(root, saved);
  const said: string[] = [];
  const ask = vi.fn(async () => { if (status === "gone") throw new TypeError("fetch failed"); return new Response("{}", { status }); });
  const run = async (args: string[], code = 0) => {
    const got: string[][] = [];
    expect(await withLastPreview(args, async given => { got.push(given); return code; }, { home, say: line => said.push(line), fetch: ask as typeof fetch })).toBe(code);
    expect(got).toHaveLength(1);
    return got[0]!;
  };
  return { home, root, said, ask, run };
}
const given = ["--preview", preview];

it.each([
  [["whoami"], ["whoami", ...given]],
  [["logout"], ["logout", ...given]],
  [["login"], ["login", ...given]],
  [["connect"], ["connect", ...given]],
  [["connect", "--name", "Build box"], ["connect", ...given, "--name", "Build box"]],
  [["connect", "zc-abcde"], ["connect", "zc-abcde", ...given]],
  [["machine", "status"], ["machine", "status", ...given]],
  [["machine", "forget", "--local-only"], ["machine", "forget", "--local-only", ...given]],
  [["connect", "--cloud", workspace, "--folder", "/w", "--once"], ["connect", "--cloud", workspace, ...given, "--folder", "/w", "--once"]],
  [["disconnect", "--cloud", workspace], ["disconnect", "--cloud", workspace, ...given]],
  [["link", "list"], ["link", "list", ...given]],
  [["host", "enroll", "--personal", "--profile", "/p"], ["host", "enroll", "--personal", "--profile", "/p", ...given]],
  [["host", "people", "list", "--json", "--profile", "/p"], ["host", "people", "list", "--json", "--profile", "/p", ...given]],
])("uses the last login's preview for %j, and says so", async (typed, expected) => {
  const t = setup();
  expect(await t.run(typed)).toEqual(expected);
  expect(t.said).toEqual([`Using preview ${preview}.`]);
  expect(t.ask).not.toHaveBeenCalled();
});

it.each([
  [["whoami", "--preview", other]],
  [["connect", "zc-abcde", "--preview", other]],
  [["connect", "--help"]],
  // A comparison code for a host here, and hosts that need no preview.
  [["connect", "123456", "--profile", "/p"]],
  [["devices", "--profile", "/p"]],
  [["disconnect", "controller-1", "--profile", "/p"]],
  [["host", "start", "--profile", "/p"]],
  [["host", "release", "--this-computer-only", "--profile", "/p"]],
  [["host", "status", "--json"]],
  [[]],
])("leaves %j as it was typed", async typed => {
  const t = setup();
  expect(await t.run(typed, 1)).toEqual(typed);
  expect(t.said).toEqual([]);
  expect(t.ask).not.toHaveBeenCalled();
});

it("adds nothing before the first login, or when what is saved isn't a preview", async () => {
  const t = setup(null);
  expect(await t.run(["whoami"])).toEqual(["whoami"]);
  writeFileSync(join(t.root, "last-preview"), "zd-1/../../v1\n");
  expect(await t.run(["whoami"])).toEqual(["whoami"]);
  expect(t.said).toEqual([]);
});

it.skipIf(process.platform === "win32")("follows no link in place of the saved preview", async () => {
  const t = setup(null), target = join(t.home, "elsewhere");
  writeFileSync(target, other + "\n");
  symlinkSync(target, join(t.root, "last-preview"));
  expect(await t.run(["whoami"])).toEqual(["whoami"]);
  // The next login replaces the link, not what it points at.
  rememberPreview(t.root, preview);
  expect(readFileSync(target, "utf8")).toBe(other + "\n");
  expect(await t.run(["whoami"])).toEqual(["whoami", ...given]);
});

it("keeps only the newest preview and leaves no draft", () => {
  const t = setup();
  rememberPreview(t.root, other);
  expect(readdirSync(t.root)).toEqual(["last-preview"]);
  expect(readFileSync(join(t.root, "last-preview"), "utf8")).toBe(other + "\n");
  expect(existsSync(join(t.home, "last-preview"))).toBe(false);
});

it("names a preview that is gone after a command failed on it, and no other failure", async () => {
  const gone = "Preview " + preview + " doesn't answer. If it is gone, sign in to another one with zeros login --preview zd-<id>/<lease>.";
  for (const [status, said] of [["gone", true], [404, true], [401, false]] as const) {
    const t = setup(preview, status);
    await t.run(["whoami"], 1);
    expect(t.said.includes(gone)).toBe(said);
    expect(t.ask).toHaveBeenCalledExactlyOnceWith(`https://dev-api.zeros.build/p/${preview}/v1/me`, expect.objectContaining({ redirect: "error" }));
  }
  // A mistyped command is not the preview's fault.
  const typo = setup(preview, "gone");
  await typo.run(["machine", "nope"], 2);
  expect(typo.ask).not.toHaveBeenCalled();
});
