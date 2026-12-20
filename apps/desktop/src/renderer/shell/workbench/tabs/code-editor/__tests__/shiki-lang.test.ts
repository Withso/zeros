import { describe, it, expect } from "vitest";
import { bundledLanguagesInfo } from "shiki";
import {
  SHIKI_LANG_BY_EXTENSION,
  SHIKI_LANG_BY_NAME,
  shikiLangForPath,
} from "../shiki-lang";

const BUNDLED = new Set(
  bundledLanguagesInfo.flatMap((info) => [info.id, ...(info.aliases ?? [])]),
);

describe("shikiLangForPath", () => {
  it("maps common extensions to shiki language ids", () => {
    expect(shikiLangForPath("a.ts")).toBe("typescript");
    expect(shikiLangForPath("a.tsx")).toBe("tsx");
    expect(shikiLangForPath("a.js")).toBe("javascript");
    expect(shikiLangForPath("a.py")).toBe("python");
    expect(shikiLangForPath("a.md")).toBe("markdown");
    expect(shikiLangForPath("deep/dir/x.rs")).toBe("rust");
  });

  it("covers the long tail incl. Swift", () => {
    expect(shikiLangForPath("ContentView.swift")).toBe("swift");
    expect(shikiLangForPath("Main.kt")).toBe("kotlin");
    expect(shikiLangForPath("app.dart")).toBe("dart");
  });

  it("handles extension-less well-known filenames", () => {
    expect(shikiLangForPath("Dockerfile")).toBe("docker");
    expect(shikiLangForPath("Makefile")).toBe("make");
  });

  it("returns null for unknown or pathless inputs", () => {
    expect(shikiLangForPath(undefined)).toBeNull();
    expect(shikiLangForPath("README")).toBeNull();
    expect(shikiLangForPath("a.unknownext")).toBeNull();
    expect(shikiLangForPath("a.constructor")).toBeNull();
    expect(shikiLangForPath("__proto__")).toBeNull();
  });

  it("colours languages outside the JavaScript world", () => {
    expect(shikiLangForPath("Main.java")).toBe("java");
    expect(shikiLangForPath("index.php")).toBe("php");
    expect(shikiLangForPath("Program.cs")).toBe("csharp");
    expect(shikiLangForPath("layout.xml")).toBe("xml");
    expect(shikiLangForPath("init.lua")).toBe("lua");
    expect(shikiLangForPath("lib/app.ex")).toBe("elixir");
    expect(shikiLangForPath("build.zig")).toBe("zig");
    expect(shikiLangForPath("flake.nix")).toBe("nix");
    expect(shikiLangForPath("main.hcl")).toBe("hcl");
    expect(shikiLangForPath("main.tf")).toBe("terraform");
    expect(shikiLangForPath("build.gradle")).toBe("groovy");
    expect(shikiLangForPath("paper.tex")).toBe("latex");
    expect(shikiLangForPath("App.csproj")).toBe("xml");
    expect(shikiLangForPath(".env")).toBe("dotenv");
    expect(shikiLangForPath("apps/web/.env.local")).toBe("dotenv");
    expect(shikiLangForPath("Gemfile")).toBe("ruby");
    expect(shikiLangForPath("CMakeLists.txt")).toBe("cmake");
    expect(shikiLangForPath("Jenkinsfile")).toBe("groovy");
  });

  it("maps every extension and filename to a language Shiki ships", () => {
    for (const [key, lang] of [
      ...Object.entries(SHIKI_LANG_BY_EXTENSION),
      ...Object.entries(SHIKI_LANG_BY_NAME),
    ]) {
      expect(BUNDLED.has(lang), `${key} → ${lang}`).toBe(true);
    }
  });
});
