import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DESIGN_MAX_FRAMES_PER_PAGE,
  DESIGN_MAX_PAGES,
} from "@zeros/protocol/design-pages";
import { DESIGN_GUIDES } from "../document";
import {
  DESIGN_RULES,
  GENERATED_DESIGN_RULES,
  ROOT_DESIGN_RULES,
  PREVIOUS_COMPOSER_ROOT_DESIGN_RULES,
  PREVIOUS_COMPOSER_DESIGN_RULES,
  LEGACY_DESIGN_RULES,
  PREVIOUS_NATIVE_DESIGN_RULES,
  PREVIOUS_PAGED_DESIGN_RULES,
  PREVIOUS_PER_PAGE_DESIGN_RULES,
  PREVIOUS_CONTRACT_DESIGN_RULES,
  PREVIOUS_MAIN_FRAME_DESIGN_RULES,
  PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES,
  PREVIOUS_INTENT_DESIGN_RULES,
  PREVIOUS_INTENT_ROOT_DESIGN_RULES,
  upgradedDesignRules,
} from "../design-rules";
import { DESIGN_SKILL_FILE, DESIGN_SKILL_SOURCE } from "../design-skill";

const format = readFileSync(
  path.join(process.cwd(), DESIGN_SKILL_SOURCE, path.dirname(DESIGN_SKILL_FILE), "reference", "format.md"),
  "utf8",
);

describe("page authoring guidance", () => {
  it("starts a project-owned rules.md and leaves how Design works to the skill", () => {
    for (const rules of [DESIGN_RULES, ROOT_DESIGN_RULES]) {
      expect(rules).toContain("Write this project's design rules here");
      expect(rules).toContain("zeros-design skill");
      expect(rules).toContain("do not gitignore it");
      expect(rules.length).toBeLessThan(600);
      expect(rules).not.toContain("Authoring contract");
    }
    expect(DESIGN_RULES).toContain("meta/canvas.json");
    // Page records and folder rules are documented once, in the skill reference.
    expect(format).toContain('{ "id", "title", "folder", "frames": [] }');
    expect(format).toContain("never `meta`, `assets` or `components`");
    expect(format).toContain("A lowercase slug is best");
    expect(format).toContain(
      `1–${DESIGN_MAX_PAGES} pages and at most ${DESIGN_MAX_FRAMES_PER_PAGE.toLocaleString("en-US")} frames per page`,
    );
  });

  it("keeps shipped generated rules recognizable with their additions intact", () => {
    // The root rules shipped before Pages; their exact bytes select the
    // generated-rules upgrade/removal path rather than custom-source ownership.
    expect(createHash("sha256").update(PREVIOUS_COMPOSER_ROOT_DESIGN_RULES).digest("hex")).toBe(
      "8b135186b610443e0de8aa7e1efc672fc0260c5e2ff34efc424620211970d150",
    );
    // The paged rules shipped with a directory-wide 256-frame sentence.
    expect(createHash("sha256").update(PREVIOUS_PAGED_DESIGN_RULES).digest("hex")).toBe(
      "f38ac7a9b872d87d8e5deedbf7ae052356ee7d88e7d9b574db6e8c7c4b62d762",
    );
    expect(GENERATED_DESIGN_RULES).toContain(PREVIOUS_PAGED_DESIGN_RULES);
    // The per-page rules shipped before the authoring contract.
    expect(createHash("sha256").update(PREVIOUS_PER_PAGE_DESIGN_RULES).digest("hex")).toBe(
      "69aa279db449eeac1e53b17ce7ee5e9e957096d11c721085851261233067b114",
    );
    expect(GENERATED_DESIGN_RULES).toContain(PREVIOUS_PER_PAGE_DESIGN_RULES);
    // The first authoring contract, which made repeats components/ files.
    expect(createHash("sha256").update(PREVIOUS_CONTRACT_DESIGN_RULES).digest("hex")).toBe(
      "7ae3af3ced5113aaad90dee21fcd26c85338e7b4a09338746b04caf55e8c0153",
    );
    expect(GENERATED_DESIGN_RULES).toContain(PREVIOUS_CONTRACT_DESIGN_RULES);
    // The main-frame contract, whose rule 1 asked for one class vocabulary.
    expect(createHash("sha256").update(PREVIOUS_MAIN_FRAME_DESIGN_RULES).digest("hex")).toBe(
      "81632af0c14ea995c968834d14a3c80c8f6a898b317c746d39b3ea062cdbd55d",
    );
    expect(GENERATED_DESIGN_RULES).toContain(PREVIOUS_MAIN_FRAME_DESIGN_RULES);
    // The global-classes contract, before controls were the only way to change an instance.
    expect(createHash("sha256").update(PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES).digest("hex")).toBe(
      "0db1c28c905cddcb9df0956ea58c6414c35bd3b4440569a60dfd1833be5dda06",
    );
    expect(GENERATED_DESIGN_RULES).toContain(PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES);
    for (const previous of [
      ROOT_DESIGN_RULES,
      PREVIOUS_INTENT_DESIGN_RULES,
      PREVIOUS_INTENT_ROOT_DESIGN_RULES,
      PREVIOUS_COMPOSER_ROOT_DESIGN_RULES,
      PREVIOUS_COMPOSER_DESIGN_RULES,
      LEGACY_DESIGN_RULES,
      PREVIOUS_NATIVE_DESIGN_RULES,
      PREVIOUS_PAGED_DESIGN_RULES,
      PREVIOUS_PER_PAGE_DESIGN_RULES,
      PREVIOUS_CONTRACT_DESIGN_RULES,
      PREVIOUS_MAIN_FRAME_DESIGN_RULES,
      PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES,
    ])
      expect(upgradedDesignRules(previous + "\nKeep our brand.\n", 2)).toBe(
        DESIGN_RULES + "\nKeep our brand.\n",
      );
    const custom = "# Project rules\nUse native Pages.\n";
    expect(upgradedDesignRules(custom, 2)).toBe(custom);
  });

  it("upgrades generated rules to the project-owned file and leaves edited rules alone", () => {
    const project = "\n## Project\nKeep the supplied brand.\n";
    expect(upgradedDesignRules(PREVIOUS_PER_PAGE_DESIGN_RULES + project, 2)).toBe(DESIGN_RULES + project);
    // Upgrading twice changes nothing more.
    expect(upgradedDesignRules(DESIGN_RULES + project, 2)).toBe(DESIGN_RULES + project);
    // One changed word makes the whole file the project's own.
    const edited = PREVIOUS_PER_PAGE_DESIGN_RULES.replace("Commit this folder together.", "Commit this folder with the app.") + project;
    expect(upgradedDesignRules(edited, 2)).toBe(edited);
    // An unpaged directory keeps its own generated rules until it moves to pages.
    expect(upgradedDesignRules(ROOT_DESIGN_RULES + project, 1)).toBe(ROOT_DESIGN_RULES + project);
  });

  it("upgrades the global-classes rules to the controls contract, keeping a project's tail and an edited file", () => {
    expect(upgradedDesignRules(PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES, 2)).toBe(DESIGN_RULES);
    const tail = "\n## Project\nKeep the supplied brand.\n";
    expect(upgradedDesignRules(PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES + tail, 2)).toBe(DESIGN_RULES + tail);
    const edited = PREVIOUS_GLOBAL_CLASSES_DESIGN_RULES.replace("Commit this folder together.", "Commit this folder with the app.");
    expect(upgradedDesignRules(edited, 2)).toBe(edited);
  });

  it("documents controls as the only way to change an instance from outside", () => {
    for (const rule of [
      "Anything an instance should change is a control",
      "zd-style-<part>",
    ])
      expect(format).toContain(rule);
  });

  it("has agents author components as main frames on the canvas, never new components/ files", () => {
    expect(format).toContain("<template data-zd-options>");
    expect(format).toContain("data-zd-slot");
    expect(format).toContain("Never add `components/<name>.html`");
    // title is an attribute an instance keeps, so it cannot name an option.
    expect(format).not.toContain('<zd-card title="Plans">');
    expect(DESIGN_GUIDES.components).toContain('"component"');
    expect(DESIGN_GUIDES.components).not.toContain("Define a reusable component as one direct components/name.html file");
    expect(DESIGN_GUIDES.components).not.toContain("an instance restyles a part with zd-style-<part>");
    expect(DESIGN_GUIDES.components).toContain("Anything an instance should change is a control");
  });

  it("keeps frame and workflow guides aligned with the active directory's pages", () => {
    expect(DESIGN_GUIDES.frame).toContain("page folder");
    expect(DESIGN_GUIDES.frame).toContain("../tokens.css");
    expect(DESIGN_GUIDES.frame).toContain("meta/canvas.json");
    expect(DESIGN_GUIDES.frame).not.toContain("top-level .html");
    expect(DESIGN_GUIDES.workflow).toContain("active Design directory");
    expect(DESIGN_GUIDES.workflow).not.toContain("only under Zeros Design/");
  });
});
