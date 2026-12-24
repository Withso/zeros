import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  OPENCODE_CHECKOUT_INSTRUCTIONS_ENV, OPENCODE_INSTRUCTIONS_MAX_BYTES, openCodeCheckoutInstructions, writeOpenCodeInstructions,
} from "../checkout-instructions";
import { openCodeLaunchEnvironment } from "../environment";

let root: string;
let checkout: string;
const contents = (text: string) => `Contents of AGENTS.md in the checkout (project instructions, checked into the codebase):\n\n${text}`;
const refused = "The host didn't load the checkout's AGENTS.md: it isn't a plain file in the checkout.";

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "opencode-instructions-")));
  checkout = path.join(root, "checkout");
  mkdirSync(checkout);
  writeFileSync(path.join(root, "outside.md"), "OUTSIDE-SECRET");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("a host's copy of the checkout's AGENTS.md for OpenCode", () => {
  it("carries the root AGENTS.md as text, at most 64 KB of it, and nothing when there is none", () => {
    expect(openCodeCheckoutInstructions(checkout)).toBe("");
    writeFileSync(path.join(checkout, "AGENTS.md"), "AGENTS-TEXT");
    expect(openCodeCheckoutInstructions(checkout)).toBe(contents("AGENTS-TEXT"));
    writeFileSync(path.join(checkout, "AGENTS.md"), `${"a".repeat(OPENCODE_INSTRUCTIONS_MAX_BYTES - 1)}é and more`);
    const cut = openCodeCheckoutInstructions(checkout);
    expect(cut).toContain("(AGENTS.md is longer than 64 KB; the rest was left out.)");
    expect(cut).not.toContain("\uFFFD");
    expect(cut).not.toContain("and more");
  });

  it.skipIf(process.platform === "win32")("never reads one through a link", () => {
    symlinkSync(path.join(root, "outside.md"), path.join(checkout, "AGENTS.md"));
    expect(openCodeCheckoutInstructions(checkout)).toBe(refused);
  });

  // Windows makes junctions and hard links without privileges, so these cases run there too.
  it("never reads one by a second name or through a junction", () => {
    linkSync(path.join(root, "outside.md"), path.join(checkout, "AGENTS.md"));
    expect(openCodeCheckoutInstructions(checkout)).toBe(refused);
    rmSync(path.join(checkout, "AGENTS.md"));
    mkdirSync(path.join(root, "elsewhere"));
    symlinkSync(path.join(root, "elsewhere"), path.join(checkout, "AGENTS.md"), "junction");
    expect(openCodeCheckoutInstructions(checkout)).toBe(refused);
  });

  it("keeps the copy in a private file named by its text, shared by sessions with the same text", async () => {
    const data = path.join(root, "data");
    const first = await writeOpenCodeInstructions("TEXT", data);
    expect(readFileSync(first, "utf8")).toBe("TEXT");
    expect(await writeOpenCodeInstructions("TEXT", data)).toBe(first);
    expect(await writeOpenCodeInstructions("OTHER", data)).not.toBe(first);
    if (process.platform !== "win32") {
      expect(statSync(first).mode & 0o777).toBe(0o600);
      expect(statSync(path.dirname(first)).mode & 0o777).toBe(0o700);
    }
  });

  it("names the copy after the account's own instructions and leaves the host's marker out of OpenCode's environment", () => {
    const env = openCodeLaunchEnvironment({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ instructions: ["mine.md"] }), [OPENCODE_CHECKOUT_INSTRUCTIONS_ENV]: "1" },
      ["file:///plugin"], "/data/copy.md");
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!).instructions).toEqual(["mine.md", "/data/copy.md"]);
    expect(env).not.toHaveProperty(OPENCODE_CHECKOUT_INSTRUCTIONS_ENV);
    expect(JSON.parse(openCodeLaunchEnvironment({}, ["file:///plugin"]).OPENCODE_CONFIG_CONTENT!)).not.toHaveProperty("instructions");
    expect(() => openCodeLaunchEnvironment({ OPENCODE_CONFIG_CONTENT: '{"instructions":"x"}' }, ["file:///plugin"], "/c.md")).toThrow("must be a list");
  });
});
