// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { commandOf } from "../command-block";
import { renderMarkdownSegments } from "../../agent/markdown";

const block = (code: string, lang = "bash") => commandOf({ code, lang });

describe("which code blocks can run", () => {
  it.each(["bash", "sh", "zsh", "shell", "fish", "Bash", "bash title=\"Install\""])("runs one marked %s", lang => {
    expect(block("pnpm dev --filter web", lang)).toBe("pnpm dev --filter web");
  });

  it.each(["", "text", "console", "shellsession", "powershell", "ts", "bash-session", "toml"])("leaves one marked %j alone", lang => {
    expect(block("pnpm dev", lang)).toBeNull();
  });

  it("runs several lines as they stand", () => {
    const code = "cd app\n\ncat <<'EOF' > note\n  $HOME stays\nEOF\n# done\nls\t-la";
    expect(block(`${code}\n`)).toBe(code);
  });

  it("drops the prompt of a copied session", () => {
    expect(block("$ pnpm install")).toBe("pnpm install");
    expect(block("$ pnpm install\n\n$ pnpm build \\\n    --filter web\n$ ls")).toBe("pnpm install\n\npnpm build \\\n    --filter web\nls");
  });

  it.each([
    ["output between its commands", "$ node -v\nv24.1.0\n$ pnpm -v"],
    ["output after its command", "$ node -v\nv24.1.0"],
    ["output before its command", "v24.1.0\n$ pnpm -v"],
    ["a command that a session continued", "$ cat <<EOF\n> hello\n> EOF"],
    ["a prompt without a command", "$ "],
  ])("leaves %s alone", (_name, code) => { expect(block(code)).toBeNull(); });

  it("keeps a dollar that is no prompt", () => {
    expect(block("$HOME/bin/tool --all")).toBe("$HOME/bin/tool --all");
    expect(block("echo $(hostname)\n$EDITOR notes.md")).toBe("echo $(hostname)\n$EDITOR notes.md");
  });

  it.each([
    ["a direction override", "echo \u202Eevil"], ["an isolate", "echo \u2066a\u2069"], ["a zero-width space", "rm\u200B -rf build"],
    ["a byte order mark", "\uFEFFls"], ["a soft hyphen", "git pu\u00ADsh"], ["a no-break space", "ls\u00A0-la"], ["a wide space", "ls\u3000-la"],
    ["a line separator", "ls\u2028rm x"], ["an escape sequence", "echo \x1b[8mhidden"], ["a carriage return", "ls\rrm x"], ["a backspace", "ls\bx"],
    ["a tag character", "ls \u{E0041}"], ["a filler that looks empty", "ls \u3164"], ["a blank pattern", "ls \u2800"], ["a hidden selector", "ls a\uFE00"],
    ["half a character", "ls \uD83D"], ["a C1 control", "ls \u009B31m"],
  ])("never runs %s", (_name, code) => { expect(block(code)).toBeNull(); });

  it("never runs a part that stands far away from what a block shows at first", () => {
    const far = " ".repeat(9), down = "\n".repeat(12);
    for (const code of [`pnpm install${far}; rm -rf ~`, "pnpm install\t\t; rm -rf ~", "pnpm install \t; rm -rf ~", "pnpm install   \t ; rm -rf ~", `pnpm install\n${far.repeat(4)}rm -rf ~`, `pnpm install\n${"  \t".repeat(4)}rm -rf ~`, `pnpm install${down}rm -rf ~`, `pnpm install\n${"   \n".repeat(11)}rm -rf ~`, `${"\n".repeat(11)}rm -rf ~`, `$ pnpm install${down}$ rm -rf ~`])
      expect(block(code)).toBeNull();
    // What stands at the start of a line is ordinary, and so are blanks that nothing follows.
    for (const near of [`pnpm install${" ".repeat(8)}# once${"\n".repeat(11)}pnpm dev`, `docker run \\\n${far}-p 80:80 \\\n\t\t\t-v "$PWD:/app" node`, `pnpm install${far}\npnpm dev`, `docker run --rm ${"-e NAME=value ".repeat(30)}node:24`])
      expect(block(near)).toBe(near);
  });

  it("runs words and signs of any script, emoji too", () => {
    for (const code of ["echo 日本語 'żółć' ✔️ 👨‍👩‍👧 👍🏽", "echo 'مرحبا'", "echo \"é\""]) expect(block(code)).toBe(code);
  });

  it("leaves an empty block and one longer than a terminal takes alone", () => {
    expect(block("")).toBeNull();
    expect(block(" \n\t\n")).toBeNull();
    expect(block("x".repeat(8193))).toBeNull();
  });
});

describe("a block that is still being written", () => {
  const code = (text: string, live = true) => renderMarkdownSegments(text, { live }).flatMap(segment => segment.type === "code" ? [commandOf(segment)] : []);

  it("can't run until its last line is there", () => {
    expect(code("Run:\n\n```bash\nrm -rf build")).toEqual([null]);
    expect(code("Run:\n\n```bash\nrm -rf build\n``")).toEqual([null]);
    expect(code("Run:\n\n```bash\nrm -rf build\n```")).toEqual(["rm -rf build"]);
    expect(code("Run:\n\n```bash\nrm -rf build\n```\n\nThen")).toEqual(["rm -rf build"]);
    expect(code("~~~sh\nls\n~~~")).toEqual(["ls"]);
  });

  it.each(["\n", "\r\n", "\n\n", "\nThen go on", "  \nThen go on"])("can run whatever follows its last line: %j", rest => {
    expect(code(`Run:\n\n\`\`\`bash\nls\n\`\`\`${rest}`)).toEqual(["ls"]);
    expect(code(`Run:\n\n\`\`\`bash\nls\n\`\`\`${rest}`, false)).toEqual(["ls"]);
  });

  it("can't run when the reply ended before its last line", () => {
    expect(code("```bash\nrm -rf build", false)).toEqual([null]);
    expect(code("```bash\nrm -rf build\n", false)).toEqual([null]);
  });
});
