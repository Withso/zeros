// Real shells in real terminals. Each shell that this computer has takes part.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stopTerminalCommand, TerminalCommand } from "@zeros/protocol/terminal-command";
import { TERMINAL_PROMPT_MARK_COMMAND } from "@zeros/protocol/terminal-keyboard";
import { commandShellLaunch, shellQuote, TERMINAL_COMMAND_STOP_KEY, TERMINAL_COMMAND_STOP_SIGNAL } from "@zeros/protocol/terminal-command-shell";
import { spawnPty } from "../../host/host-pty";
import { configureInteractiveShell } from "../shell-setup";
import { endTerminalPrograms } from "../terminal-programs";

// A Mac's own bash and zsh, which its terminals run, before newer ones.
const mac = process.platform === "darwin", linux = process.platform === "linux";
const found = (name: string) => [...(mac ? ["/bin"] : []), ...(process.env.PATH ?? "").split(path.delimiter), "/bin", "/usr/bin"].map(folder => path.join(folder, name)).find(existsSync);
const shells = process.platform === "win32" ? [] : ["bash", "zsh", "fish"].flatMap(name => found(name) ?? []);
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-command-shell-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function home(files: Record<string, string> = {}): string {
  const folder = mkdtempSync(path.join(root, "home-"));
  mkdirSync(path.join(folder, ".config/fish/functions"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(folder, name), text);
  return folder;
}

const token = "0f".repeat(16);

const inBytes = (text: string) => [...Buffer.from(text)].map(byte => `\\x${byte.toString(16).padStart(2, "0")}`).join("");

/** `limited`: a bash without files. On Linux nothing outside can signal it. `closed`: our own words can't open /dev/tty. */
function terminal(shell: string, options: { command?: string; home?: string; limited?: boolean; closed?: boolean; text?: string; env?: Record<string, string> } = {}) {
  const folder = options.home ?? home();
  const env: Record<string, string> = { HOME: folder, PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: mac ? "en_US.UTF-8" : "C.UTF-8", USER: "person", SHELL: shell, ...options.env };
  const args = options.limited ? ["--noprofile", "--norc", "-i"] : ["-l"];
  configureInteractiveShell(shell, args, env);
  const command = new TerminalCommand(token);
  let killed = false;
  const launch = options.command === undefined ? { file: shell, args } : commandShellLaunch(shell, args, options.command, token, { stopKey: options.limited && linux })!;
  const pty = spawnPty(launch.file, options.closed ? launch.args.map(arg => arg.replaceAll(inBytes("/dev/tty"), () => inBytes("/dev/no/tty"))) : options.text ? launch.args.map(arg => arg.replaceAll(inBytes(listed), () => inBytes(options.text!)).replaceAll(inBytes(waits), () => inBytes(waitsAndSays))) : launch.args,
    { cwd: folder, env, cols: 100, rows: 30, name: "xterm-256color" });
  let shown = "", output = "", closed: number | undefined;
  const waiting = new Set<() => void>();
  const changed = () => { for (const look of waiting) look(); };
  const take = (parts: ReturnType<TerminalCommand["read"]>) => {
    for (const part of parts) if (part.end === undefined) { shown += part.data; if (part.command) output += part.data; }
    changed();
  };
  const born = Date.now(); let raw = "";
  pty.onData(data => {
    raw += `${Date.now() - born}:${data}`;
    // A shell that asks what the terminal is waits for the answer.
    if (data.includes("\x1b[c") || data.includes("\x1b[0c")) pty.write("\x1b[?62;c");
    take(options.command === undefined ? [{ data }] : command.read(data));
  });
  pty.onExit(({ exitCode, signal }) => { closed = exitCode; take(command.closed(signal ? null : exitCode)); });
  const until = (what: string, done: () => boolean) => new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(look); reject(new Error(`${what}: ${JSON.stringify(shown)}`)); }, 15_000);
    const look = () => { if (done()) { clearTimeout(timer); waiting.delete(look); resolve(); } };
    waiting.add(look); look();
  });
  return {
    pty, command, folder, until, get raw() { return raw; }, get age() { return Date.now() - born; },
    // fish says each folder it goes to, which no terminal shows.
    // eslint-disable-next-line no-control-regex -- terminal sequences
    get output() { return output.replaceAll("\r\n", "\n").replace(/\x1b\]7;.*?(?:\x07|\x1b\\)/g, ""); },
    get shown() { return shown; },
    get closed() { return closed; },
    /** Whether Ctrl+C didn't help. */
    get killed() { return killed; },
    ended: () => until("the end of the command", () => !!command.end),
    prints: (text: string) => until(`"${text}"`, () => shown.includes(text)),
    /** As the owner of the shell does it. */
    stop() { stopTerminalCommand(command, { signal: () => { if (options.limited && linux) pty.write(TERMINAL_COMMAND_STOP_KEY); else try { process.kill(pty.pid, TERMINAL_COMMAND_STOP_SIGNAL); } catch { /* it is over */ } }, write: data => pty.write(data), kill: () => { killed = true; endTerminalPrograms(pty.pid); } }); },
    async close() { if (closed !== undefined) return;
      // What was typed last is still on its way, and must not reach a terminal that opens next.
      await new Promise(resolve => setTimeout(resolve, 50));
      endTerminalPrograms(pty.pid); await until("the shell's exit", () => closed !== undefined); },
  };
}

async function run(shell: string, command: string, options: { home?: string; limited?: boolean; during?: (it: ReturnType<typeof terminal>) => Promise<void> } = {}) {
  const it = terminal(shell, { command, home: options.home, limited: options.limited });
  try { await options.during?.(it); await it.ended(); return { output: it.output, ...it.command.end, state: it.command.state, killed: it.killed, folder: it.folder }; }
  finally { await it.close(); }
}

for (const shell of shells) {
  const name = path.basename(shell), fish = name === "fish";
  describe.concurrent(`a command in ${name}`, () => {
    it("says its output and its exit code, and nothing else", async ({ expect }) => {
      expect(await run(shell, "echo hi; echo there")).toMatchObject({ output: "hi\nthere\n", exitCode: 0 });
      expect(await run(shell, "printf 'no line end'")).toMatchObject({ output: "no line end", exitCode: 0 });
      expect(await run(shell, "echo a\nexit 3")).toMatchObject({ output: "a\n", exitCode: 3 });
      expect(await run(shell, "sh -c 'exit 7'\nexit")).toMatchObject({ output: "", exitCode: 7 });
      const slash = fish ? "'\\\\'" : "'\\'";
      expect(await run(shell, `echo "it's" 'a "quote"' ${slash} "hi!!" # not this`)).toMatchObject({ output: `it's a "quote" \\ hi!!\n`, exitCode: 0 });
    });

    it("says a code as the system would report it", async ({ expect }) => {
      const codes = fish ? { "exit -1": 255, "function f; return -1; end; f": 255, "sh -c 'exit 200'": 200, "true; return 3; true": 3 }
        : { "exit -1": 255, "exit 1000": 232, "exit 256": 0, "f() { return -1; }; f": 255, "sh -c 'exit 200'": 200 };
      for (const [command, exitCode] of Object.entries(codes)) expect({ command, ...await run(shell, command) }).toMatchObject({ command, exitCode });
    });

    it("goes on after a file that it reads ends early", async ({ expect }) => {
      const files = home({ "early.sh": fish ? "echo early\nexit 4\necho not this\n" : "echo early\nreturn 4\necho not this\n", ".config/fish/functions/uname.fish": "exit\n" });
      // Fish leaves some of its own files that way, such as the one of `seq`.
      expect(await run(shell, `uname >/dev/null\n. ~/early.sh\necho $${fish ? "status" : "?"}`, { home: files })).toMatchObject({ output: expect.stringMatching(/early\n4\n$/), exitCode: 0 });
    });

    it("carries on after a line that fails, and counts the last one", async ({ expect }) => {
      expect(await run(shell, "false\necho carried on")).toMatchObject({ output: "carried on\n", exitCode: 0 });
      expect((await run(shell, "echo x\nls /nothing-here")).exitCode).not.toBe(0);
      const wrong = await run(shell, "echo 'unfinished");
      expect(wrong.exitCode).not.toBe(0);
      expect(wrong.output).toContain(fish ? "quotes" : "'");
    });

    it("takes a line that a command asks for from the terminal", async ({ expect }) => {
      const answered = await run(shell, "sh -c 'echo name; read name; echo got $name'\necho next", { during: async it => { await it.prints("name\r\n"); it.pty.write("bob\r"); } });
      expect(answered).toMatchObject({ output: "name\nbob\ngot bob\nnext\n", exitCode: 0 });
    });

    it("becomes the terminal itself, where the command left it", async ({ expect }) => {
      const it = terminal(shell, { command: fish ? "cd /usr/share\nset -x LEFT there" : "cd /usr/share\nexport LEFT=there" });
      try {
        await it.ended();
        it.pty.write("echo $PWD-$LEFT-$((40+2)) $TERM\r".replace("$((40+2))", fish ? "(math 40+2)" : "$((40+2))"));
        await it.prints("/usr/share-there-42 xterm-256color");
        expect(it.output).toBe("");
        expect(it.shown).not.toContain(token);
        // A normal one: Ctrl+C ends the line that runs there, not the shell.
        it.pty.write("sleep 30\r");
        await new Promise(resolve => setTimeout(resolve, 300));
        it.pty.write("\x03");
        it.pty.write("echo still-$PWD\r");
        await it.prints("still-/usr/share");
      } finally { await it.close(); }
    });

    it("goes on where the command looks for programs by their name", async ({ expect }) => {
      expect(await run(shell, "pkill -f 'next dev'; echo restarted")).toMatchObject({ output: "restarted\n", exitCode: 0 });
      const { output } = await run(shell, `ps -A -ww -o args= | grep 'only-[i]n-${name}'; env | grep 'only-[i]n'; echo that was all # only-in-${name}`);
      expect(output).toBe("that was all\n");
    });

    it("leaves a server in the background alone when Ctrl+C is pressed at the prompt, and has it among its jobs", async ({ expect }) => {
      const it = terminal(shell, { command: `sh -c 'trap "exit 0" INT; echo server $$; while :; do sleep 0.1; done' &\nsleep 0.3` });
      try {
        await it.ended();
        const server = Number(/server (\d+)/.exec(it.output)![1]);
        // A slow computer still throws away what is typed after the key.
        const answers = async (after: string) => {
          await expect.poll(() => { if (!it.shown.includes(`${after}-prompt`)) it.pty.write(`echo ${after}''-prompt\r`); return it.shown; }, { interval: 300, timeout: 10_000 }).toContain(`${after}-prompt`);
        };
        const presses = async (after: string) => { it.pty.write("\x03"); await answers(after); };
        await answers("the");
        await presses("first");
        it.pty.write("sleep 30\r");
        await new Promise(resolve => setTimeout(resolve, 300));
        await presses("second");
        expect(() => process.kill(server, 0)).not.toThrow();
        it.pty.write("jobs; echo list''ed\r");
        await it.prints("listed");
        expect(it.shown.split("second-prompt").at(-1)).toMatch(/while :/);
      } finally { await it.close(); }
    });

    it("keeps what the command set in front of what the person's files set, which run once", async ({ expect }) => {
      const files = "echo Welcome; echo start >>~/starts.txt; export PATH=/from-files:$PATH\n";
      const it = terminal(shell, { command: fish ? "set -gx PATH /from-command $PATH; echo $PATH[1]" : "export PATH=/from-command:$PATH; echo ${PATH%%:*}",
        home: home({ ".bash_profile": files, ".zprofile": files, ".config/fish/config.fish": "echo Welcome; echo start >>~/starts.txt; set -gx PATH /from-files $PATH\n" }) });
      try {
        await it.ended();
        expect(it.output).toBe("/from-command\n");
        it.pty.write(fish ? "echo first-(string join : $PATH[1..2])\r" : "echo first-$PATH\r");
        await it.prints("first-/from-command:/from-files");
        expect(it.shown.match(/Welcome\r/g)).toHaveLength(1);
        expect(readFileSync(path.join(it.folder, "starts.txt"), "utf8")).toBe("start\n");
      } finally { await it.close(); }
    });

    it("is still a terminal after a command that leaves the shell, and has nothing of ours in it", async ({ expect }) => {
      for (const [command, exitCode] of [["cd /usr\nexit 3", 3], ["true", 0]] as const) {
        const it = terminal(shell, { command });
        try {
          await it.ended();
          expect(it.command.end).toEqual({ exitCode });
          // A terminal shows what is typed before the prompt twice. Only what stands between the two words was printed.
          // `_` is a shell's own last word.
          it.pty.write(fish ? "echo from-(math 0+1); functions -a | string match '__zcmd_*' | string match -v __zcmd_term; set -n | string match '__zcmd_*'; functions -q exit; echo exit-$status\r"
            : "echo from-$((0+1)); typeset -f | grep -E '__zcmd_|^exit'; typeset -p | grep __zcmd_ | grep -v ' _='; trap | grep EXIT; echo exit-$((0+1))\r");
          await it.until("the answer", () => /exit-\d/.test(it.shown));
          expect(/from-1\r\n([^]*)$/.exec(it.shown)?.[1]).toMatch(/^exit-1/);
        } finally { await it.close(); }
      }
    });

    it("leaves the app's own marks and hooks in the shell", async () => {
      // As the app's own files for zsh do it. Bash gets it from the environment, fish as an argument.
      const folder = home({ ".zshrc": `__zeros_mark() { ${TERMINAL_PROMPT_MARK_COMMAND}; }; precmd_functions+=(__zeros_mark)\n` });
      const it = terminal(shell, { command: fish ? "set -gx PATH /first $PATH" : "export PATH=/first:$PATH", home: folder, env: { ZEROS_GIT_AUTH_HELPER: "/git/helper", PATH: "/git:/usr/bin:/bin" } });
      try {
        await it.ended();
        const marks = () => it.shown.split("\x1b]133;A").length;
        await it.until("the first prompt's mark", () => marks() > 1);
        const before = marks();
        it.pty.write("true\r");
        await it.until("the next prompt's mark", () => marks() > before);
        it.pty.write(fish ? "echo path-$PATH[1]\r" : "echo path-${PATH%%:*}\r");
        await it.prints("path-/first");
      } finally { await it.close(); }
    });

    it("counts the programs that it starts in the background from one", async ({ expect }) => {
      const ended = await run(shell, `sleep 377 & sleep 378 &\nsleep 0.3; kill %2 && kill %1 && echo both ended`);
      expect(ended).toMatchObject({ output: expect.stringContaining("both ended\n"), exitCode: 0 });
      // Only zsh says the numbers here. It also says at once when a program ends, before or after the last words.
      expect(ended.output).toMatch(name === "zsh" ? /^\[1\] \d+\n\[2\] \d+\n/ : /^both ended/);
      const { output } = await run(shell, `${fish ? "jobs >/dev/null" : "jobs"}; echo none`);
      expect(output).toBe("none\n");
    });

    it.skipIf(fish)("runs what the command wants done at its exit, and says its code after that", async ({ expect }) => {
      for (const [command, exitCode] of [["trap 'echo cleaned' EXIT\necho did", 0], ["trap 'echo cleaned' EXIT; echo did; exit 3", 3], ["set -e; trap 'echo cleaned' EXIT; echo did; false; echo not this", 1],
        ["trap 'code=$?; echo cleaned >&2; exit $((code + 1))' EXIT; echo did; exit 3", 4], ["word=$(trap 'echo cleaned' EXIT; echo did); (exit 3); echo \"$word\" | cat", 0]] as const)
        expect({ command, ...await run(shell, command) }).toMatchObject({ command, output: "did\ncleaned\n", exitCode });
      // Where the shell leaves by itself, and the command says the code on its way out.
      for (const [command, exitCode] of [["set -e\ntrap 'echo cleaned; exit 5' EXIT\necho did\nfalse\necho not this", 5], ["set -e\nclean() { code=$?; echo cleaned; exit $code; }\ntrap clean EXIT\necho did\nsh -c 'exit 3'\necho not this", 3]] as const)
        expect({ command, ...await run(shell, command) }).toMatchObject({ command, output: "did\ncleaned\n", exitCode });
      // Undone by the command itself.
      expect(await run(shell, "trap 'echo cleaned' EXIT; echo did; trap - EXIT")).toMatchObject({ output: "did\n", exitCode: 0 });
      const stopped = await run(shell, "trap 'echo cleaned' EXIT; echo did; sleep 30; echo not this", { during: async it => { await it.prints("did"); it.stop(); } });
      expect(stopped).toMatchObject({ output: expect.stringMatching(/did\n[^]*cleaned\n/), stopped: true, killed: false });
      expect(stopped.output).not.toContain("not this");
      // The key of the stop comes while that goes on already, and doesn't cut it short.
      const slow = await run(shell, "trap 'sleep 0.4; echo cleaned' EXIT; echo did; while :; do :; done", { during: async it => { await it.prints("did"); it.stop(); } });
      expect(slow).toMatchObject({ output: expect.stringContaining("cleaned\n"), exitCode: 130, killed: false });
    });

    it.skipIf(fish)("leaves no program behind when it leaves for what the command wants done at its exit", async ({ expect }) => {
      const server = `sh -c 'trap "" HUP; echo $$ >server; while :; do sleep 0.1; done' &\nwhile [ ! -s server ]; do sleep 0.1; done`;
      for (const [command, output, exitCode] of [[`trap 'echo cleaned' EXIT; ${server}; echo did; (exit 3)`, "did\ncleaned\n", 3], [`trap 'echo cleaned; exit 5' EXIT; ${server}; echo did; exit 3`, "did\ncleaned\n", 5],
        [`trap 'x=$(exit 1); kill -KILL $!; echo $?' EXIT; ${server}; echo did`, "did\n0\n", 0]] as const) {
        const ended = await run(shell, command), id = Number(readFileSync(path.join(ended.folder, "server"), "utf8"));
        const alive = () => { try { process.kill(id, 0); return true; } catch { return false; } }, left = alive();
        if (left) process.kill(id, "SIGKILL");
        expect({ command, ...ended, left }).toMatchObject({ command, output: expect.stringMatching(new RegExp(`${output}$`)), exitCode, left: false });
      }
    });

    it("is a terminal that closes without a word when the person leaves it", async ({ expect }) => {
      const own = "trap 'echo mine' EXIT\n";
      for (const folder of [home(), home({ ".bash_profile": own, ".zshrc": own }), home({ ".zshrc": "emulate sh\n" })]) {
        const it = terminal(shell, { command: "echo did", home: folder });
        try {
          await it.ended();
          it.pty.write("echo still th''ere\r");
          await it.prints("still there");
          it.pty.write("exit\r");
          await it.until("the shell's exit", () => it.closed !== undefined);
          expect(it.shown).not.toMatch(/not found|__zcmd/);
        } finally { await it.close(); }
      }
    });

    it.skipIf(!linux || fish)("leaves no file of ours open", async ({ expect }) => {
      const { output } = await run(shell, "ls -l /proc/$$/fd /proc/self/fd");
      expect(output).toContain("/dev/pts/");
      expect(output).not.toMatch(/zeros\./);
    });

    it.skipIf(fish)("runs where the person's files have an alias for exit", async ({ expect }) => {
      const folder = home({ ".bash_profile": "shopt -s expand_aliases; alias exit='echo mine'\n", ".zshrc": "alias exit='echo mine'\n" });
      expect(await run(shell, "echo did\nexit 3", { home: folder })).toMatchObject({ output: "did\nmine 3\n", exitCode: 0 });
    });

    it.skipIf(name !== "zsh")("runs after the first prompt is worked out, which may erase what stands there", async ({ expect }) => {
      const it = terminal(shell, { command: "echo did", home: home({ ".zshrc": "setopt promptsubst; PROMPT='$(print erased >/dev/tty)> '\n" }) });
      try {
        await it.ended();
        await it.prints("erased");
        expect(it.shown.replace(/[^]*?(erased|did)[^]*/, "$1")).toBe("erased");
        expect(it.output).toBe("did\n");
      } finally { await it.close(); }
    });

    it("stops every line at once, also when the program takes Ctrl+C itself", async ({ expect }) => {
      const stop = (text: string) => async (it: ReturnType<typeof terminal>) => { await it.prints(text); await new Promise(resolve => setTimeout(resolve, 100)); it.stop(); };
      expect(await run(shell, "echo go; sleep 30\necho after", { during: stop("go\r\n") })).toMatchObject({ output: expect.stringMatching(/^go\n\^C\n*$/), stopped: true });
      const polite = await run(shell, `sh -c 'trap "echo bye; exit 0" INT; echo serving; while :; do sleep 0.1; done'\necho after`, { during: stop("serving\r\n") });
      expect(polite).toMatchObject({ stopped: true, output: expect.stringContaining("bye") });
      expect(polite.output).not.toContain("after");
      const asks = await run(shell, "echo go; read answer\necho after >after.txt", { during: stop("go\r\n") });
      expect(asks).toMatchObject({ exitCode: 130, stopped: true });
      expect(existsSync(path.join(asks.folder, "after.txt"))).toBe(false);
      // Its own word for Ctrl+C is heard, and what comes after it doesn't go on.
      const own = await run(shell, fish ? "function mine --on-signal INT; echo mine; end; echo go; sleep 30\nsleep 0.05\necho later" : "trap 'echo mine' INT; echo go; sleep 30\nsleep 0.05\necho later", { during: stop("go\r\n") });
      expect(own).toMatchObject({ exitCode: 130, stopped: true });
      expect(own.output).not.toContain("later");
      const loop = await run(shell, fish ? "while true; echo turn; sleep 0.1; end" : "while true; do echo turn; sleep 0.1; done", { during: stop("turn\r\n") });
      expect(loop.stopped).toBe(true);
    });

    it("goes on in the same shell after a stop", async ({ expect }) => {
      const it = terminal(shell, { command: `cd /usr\n${fish ? "set -gx PATH /from-command $PATH; set KEPT yes" : "export PATH=/from-command:$PATH; KEPT=yes"}\necho go; sleep 30` });
      try {
        await it.prints("go\r\n");
        await new Promise(resolve => setTimeout(resolve, 100));
        it.stop();
        await it.ended();
        expect(it.command.end).toEqual({ exitCode: 130, stopped: true });
        it.pty.write("\x03");
        await expect.poll(() => {
          it.pty.write(fish ? "echo at-$PWD-$KEPT-$PATH[1]\r" : "echo at-$PWD-$KEPT-${PATH%%:*}\r");
          return it.shown;
        }, { interval: 400, timeout: 10_000 }).toContain("at-/usr-yes-/from-command");
      } finally { await it.close(); }
    });

    it("goes on after a stop that the app is too busy to see through", async ({ expect }) => {
      const it = terminal(shell, { command: "cd /usr\necho go; read answer\necho after" });
      try {
        await it.prints("go\r\n");
        await new Promise(resolve => setTimeout(resolve, 100));
        it.stop();
        // The shell stops by itself meanwhile. A Mac's terminal throws away what is unread when the key of the stop comes.
        await new Promise(resolve => setImmediate(resolve));
        for (const until = Date.now() + 1_000; Date.now() < until;);
        await it.ended();
        expect(it.command.end).toEqual({ exitCode: 130, stopped: true });
        it.pty.write("echo still-$PWD\r");
        await it.prints("still-/usr");
      } finally { await it.close(); }
    });

    // Fish says all of its marks there.
    it.skipIf(fish)("keeps no word about a terminal that it can't open", async ({ expect }) => {
      const it = terminal(shell, { command: "echo go; read answer", closed: true });
      try {
        await it.prints("go\r\n");
        await new Promise(resolve => setTimeout(resolve, 100));
        it.stop();
        await it.ended();
        expect(it.command.end).toEqual({ exitCode: 130, stopped: true });
        expect(it.output).toMatch(/^go\n(?:\^C)?\n*$/);
      } finally { await it.close(); }
    });

    it("ends everything that a stopped command started, wherever it was started from", async ({ expect }) => {
      const alive = (id: string) => { try { process.kill(Number(id), 0); return true; } catch { return false; } };
      const wait = fish ? "&; wait" : "& wait";
      for (const command of [
        `sh -c 'echo one $$; exec sleep 300' ${fish ? "&;" : "&"} sh -c 'echo two $$; exec sleep 300' ${wait}`,
        // One in the background, one in front.
        `sh -c 'echo one $$; exec sleep 300' &\nsh -c 'echo two $$; exec sleep 300'\necho after`,
        // The second has lost whoever started it, and neither listens to a polite word.
        `sh -c 'sh -c "trap \\"\\" HUP INT TERM; echo one \\$\\$; exec sleep 300" & exec sh -c "trap \\"\\" HUP INT TERM; echo two \\$\\$; exec sleep 300"' ${wait}`,
      ]) {
        const it = terminal(shell, { command });
        try {
          await it.until("both programs", () => /one \d+\s/.test(it.output) && /two \d+\s/.test(it.output));
          const programs = [...it.output.matchAll(/(?:one|two) (\d+)/g)].map(found => found[1]!);
          it.stop();
          await it.ended();
          expect(it.command.end).toMatchObject({ stopped: true });
          await expect.poll(() => programs.filter(alive), { timeout: 2_000 }).toEqual([]);
          // A slow computer may need the last resort for the deaf ones, which ends the shell too.
          if (it.killed && command.includes("trap")) continue;
          expect(it.command.end).toEqual({ exitCode: 130, stopped: true });
          it.pty.write("echo still-here-$PWD\r");
          await it.prints(`still-here-${it.folder}`);
        } finally { await it.close(); }
      }
    });

    it("never runs it when it is stopped while the shell's own files still work", async ({ expect }) => {
      for (const file of ["sleep 2\n", fish ? "sh -c 'echo Update now?; read answer'\n" : "echo 'Update now?'; read answer\n"]) {
        const it = terminal(shell, { command: "echo ran >ran.txt", home: home({ ".bash_profile": file, ".zshrc": file, ".config/fish/config.fish": file }) });
        try {
          if (file.includes("Update")) await it.prints("Update now?"); else await new Promise(resolve => setTimeout(resolve, 300));
          it.stop();
          await it.ended();
          await it.until("the shell's exit", () => it.closed !== undefined);
          expect(it.command.state).toEqual({ output: "", end: { exitCode: null, stopped: true } });
          expect(existsSync(path.join(it.folder, "ran.txt"))).toBe(false);
        } finally { await it.close(); }
      }
    });

    it("ends with the code of a program that took the shell's place", async ({ expect }) => {
      // Node 22 can lose what is unread when the last program of a terminal ends, so this one waits until it was read.
      const during = async (it: ReturnType<typeof terminal>) => { await it.prints("replaced\r\n"); it.pty.write("\r"); };
      expect(await run(shell, "exec sh -c 'echo replaced; read go; exit 4'", { during })).toMatchObject({ output: expect.stringMatching(/^replaced\n+$/), exitCode: 4 });
    });

    it("leaves what the person's own files print, change and wait for out of the output", async ({ expect }) => {
      const files = { ".bash_profile": ". ~/.bashrc\n", ".bashrc": "echo Last login: today; sleep 0.2; PROMPT_COMMAND='export FOLDER=mine; echo loading'\n",
        ".zshrc": "echo Last login: today; sleep 0.2; precmd() { export FOLDER=mine; echo loading; }\n",
        ".config/fish/config.fish": "echo Last login: today; sleep 0.2; function folder --on-event fish_prompt; set -gx FOLDER mine; echo loading; end\n" };
      const it = terminal(shell, { command: "sh -c 'echo $FOLDER'", home: home(files) });
      try {
        await it.ended();
        expect(it.output).toBe("mine\n");
        expect(it.shown).toMatch(/^[^]*Last login: today[^]*loading[^]*mine/);
      } finally { await it.close(); }
      const asks = terminal(shell, { command: "echo ran", home: home(Object.fromEntries(Object.keys(files).map(file =>
        [file, file === ".bash_profile" ? ". ~/.bashrc\n" : fish ? "status is-interactive; and test -z \"$ASKED\"; and sh -c 'echo Update now?; read answer'; set -gx ASKED 1\n"
          : "[ -n \"$ASKED\" ] || { echo 'Update now?'; read answer; export ASKED=1; }\n"]))) });
      try {
        await asks.prints("Update now?");
        expect(asks.command.end).toBeUndefined();
        expect(asks.output).toBe("");
        asks.pty.write("n\r");
        await asks.ended();
        expect(asks.output).toBe("ran\n");
      } finally { await asks.close(); }
    });

    it("has the environment of a terminal that the person opens there", async ({ expect }) => {
      const files = { ".bash_profile": "export FROM_LOGIN=1; . ~/.bashrc\n", ".bashrc": "export FROM_RC=1\n", ".zprofile": "export FROM_LOGIN=1\n", ".zshrc": "export FROM_RC=1\n",
        ".config/fish/config.fish": "status is-login; and set -gx FROM_LOGIN 1; status is-interactive; and set -gx FROM_RC 1\n" };
      const folder = home(files);
      const typed = terminal(shell, { home: folder });
      try {
        await new Promise(resolve => setTimeout(resolve, 500));
        typed.pty.write("env > typed.txt; echo wrote-$PWD\r");
        await typed.prints(`wrote-${folder}`);
      } finally { await typed.close(); }
      await run(shell, "env > run.txt", { home: folder });
      // How often a shell stood in for another says nothing.
      const read = (file: string) => readFileSync(path.join(folder, file), "utf8").split("\n").filter(line => line && !/^(?:_|SHLVL|OLDPWD)=/.test(line)).sort();
      expect(read("run.txt")).toEqual(read("typed.txt"));
      expect(read("run.txt")).toEqual(expect.arrayContaining(["FROM_LOGIN=1", "FROM_RC=1"]));
      expect(readFileSync(path.join(folder, "run.txt"), "utf8")).not.toContain(token);
    });

    it("leaves the terminal with what only the files of a login shell set up", async () => {
      const login = "alias hey='echo from-alias'\ngreet() { echo from-function; }\n";
      const it = terminal(shell, { command: "true", home: home({ ".bash_profile": `${login}PS1='mine> '\n`, ".zprofile": login, ".zshrc": "PS1='mine> '\n",
        ".config/fish/config.fish": "if status is-login; alias hey 'echo from-alias'; function greet; echo from-function; end; function fish_prompt; echo -n 'mine> '; end; end\n" }) });
      try {
        await it.ended();
        await it.prints("mine> ");
        it.pty.write("hey; greet\r");
        await it.until("the alias and the function", () => /from-alias\r?\n[^]*from-function\r?\n/.test(it.shown));
      } finally { await it.close(); }
    });

    it("writes nothing of it into the shell's history", async ({ expect }) => {
      const folder = home({ ".bash_profile": "HISTFILE=~/history\nshopt -s histappend\n", ".zshrc": "HISTFILE=~/history; SAVEHIST=100; HISTSIZE=100; setopt INC_APPEND_HISTORY\n" });
      writeFileSync(path.join(folder, "history"), "earlier\n");
      const it = terminal(shell, { command: "echo from-the-chat", home: folder });
      try {
        await it.ended();
        it.pty.write("echo typed-$((1+1))\r".replace("$((1+1))", fish ? "(math 1+1)" : "$((1+1))"));
        await it.prints("typed-2");
        it.pty.write("exit\r");
        await it.until("the shell's exit", () => it.closed !== undefined);
      } finally { await it.close(); }
      const history = fish ? path.join(folder, ".local/share/fish/fish_history") : path.join(folder, "history");
      const text = existsSync(history) ? readFileSync(history, "utf8") : "";
      expect(text).not.toMatch(/7717|__zeros|from-the-chat/);
      if (!fish) expect(text).toContain("earlier");
    });

    it.skipIf(fish)("runs a here-document, and hides what tracing would say of the end", async ({ expect }) => {
      expect(await run(shell, "cat <<'END'\nline $HOME\nEND\necho done")).toMatchObject({ output: "line $HOME\ndone\n", exitCode: 0 });
      expect(await run(shell, "set -e\nfalse\necho no")).toMatchObject({ output: "", exitCode: 1 });
      const traced = await run(shell, "set -eux\necho traced");
      expect(traced.output).toMatch(/^\+[^\n]*echo traced\ntraced\n$/);
      expect(await run(shell, "exec >quiet.txt\necho into")).toMatchObject({ output: "", exitCode: 0 });
    });
  });
}

for (const bash of shells.filter(shell => shell.endsWith("bash"))) describe.concurrent("a command in a bash that is limited to its workspace", () => {
  it("stops wherever it is, and is a terminal afterwards", async ({ expect }) => {
    for (const command of ["echo go; sleep 30\necho after", "echo go; read answer\necho after", "while true; do echo go; sleep 0.1; done\necho after", "work() { echo go; sleep 30; echo after; }\nwork\necho after",
      "sleep 300 & echo go; wait\necho after", "echo go; sleep 30"]) {
      const it = terminal(bash, { command, limited: true });
      try {
        await it.prints("go\r\n");
        await new Promise(resolve => setTimeout(resolve, 150));
        it.stop();
        await it.ended();
        expect({ command, end: it.command.end, killed: it.killed }).toEqual({ command, end: { exitCode: 130, stopped: true }, killed: false });
        expect(it.output).not.toContain("after");
        it.pty.write("jobs -r; jobs -s; echo still''-here\r");
        await it.prints("still-here");
        expect(it.shown).not.toMatch(/(?:Running|Stopped).*sleep/);
      } finally { await it.close(); }
    }
  });

  it("is that terminal itself, with what it was given and nothing of ours", async ({ expect }) => {
    const it = terminal(bash, { command: "cd /usr; export LEFT=there; sh -c 'exit 5'", limited: true });
    try {
      await it.ended();
      expect(it.command.end).toEqual({ exitCode: 5 });
      it.pty.write("echo $PWD-$LEFT; set | grep -c __zcmd_; trap; echo $PROMPT_COMMAND | grep -cE 'zeros|zcmd'; echo do''ne\r");
      await it.prints("done");
      expect(it.shown).toMatch(/\/usr-there\r\n0\r\n[^]*\r\n0\r\ndone/);
      expect(it.shown).not.toContain("DEBUG");
    } finally { await it.close(); }
  });

  it("reads the files of a shell that isn't a login shell", async ({ expect }) => {
    const folder = home({ ".bashrc": "export FROM_RC=1\n", ".bash_profile": "export FROM_LOGIN=1\n" }), launch = commandShellLaunch(bash, [], "echo $FROM_RC-$FROM_LOGIN; exit 2", token)!;
    const pty = spawnPty(launch.file, launch.args, { cwd: folder, env: { HOME: folder, PATH: "/usr/bin:/bin", TERM: "xterm-256color" }, cols: 100, rows: 30, name: "xterm-256color" });
    const command = new TerminalCommand(token);
    try {
      pty.onData(data => { command.read(data); });
      await expect.poll(() => command.state, { timeout: 10_000 }).toEqual({ output: "1-\r\n", end: { exitCode: 2 } });
    } finally { endTerminalPrograms(pty.pid); }
  });
});

it("takes the longest command that a terminal takes, also quoted once more", () => {
  for (const [shell, args] of [["/bin/bash", ["-l"]], ["/bin/zsh", ["-l"]], ["/usr/bin/fish", ["-l"]], ["/bin/bash", ["--noprofile", "--norc", "-i"]]] as const) for (const letter of ["'", "字", "😀"]) {
    const text = letter.repeat(8_192 / letter.length), launch = commandShellLaunch(shell, args, text, token)!;
    // Linux takes no longer argument.
    expect(Buffer.byteLength([launch.file, ...launch.args].map(shellQuote).join(" "))).toBeLessThan(shell === "/bin/zsh" ? 262_144 : 131_072);
    for (const argument of launch.args) { expect(Buffer.byteLength(argument)).toBeLessThan(131_072); expect(argument).not.toContain(letter.repeat(20)); }
  }
});

it("has a shell to try", () => { expect(shells.length > 0 || process.platform === "win32").toBe(true); });

const listed = "    if [ ! \"$here\" ]; then\n      set -- $(ps -o tty= -p $$)\n      # Without a terminal, \"?\" would stand for every program that has none.\n      case $1 in *[0-9]) here=$1;; *) return 1;; esac\n    fi\n    # Of this terminal only, and without its name: a Mac goes through all of /dev for each name that it says.\n    list=$(ps -t \"$here\" -o pid= -o ppid= -o stat=) || return\n    last=7 own=\" $$ $PPID \"\n    while read -r id from state; do\n", waits = "builtin wait; }; } 2>/dev/null", waitsAndSays = "echo \"turn fallback\" >>\"$HOME/ps.log\"; builtin jobs -l >>\"$HOME/ps.log\"; builtin wait; echo \"turn waited $?\" >>\"$HOME/ps.log\"; }; } 2>/dev/null";
const textNow = "    if [ ! \"$here\" ]; then\n      set -- $(ps -o tty= -p $$); echo \"turn name $? $*\" >>\"$HOME/ps.log\"\n      # Without a terminal, \"?\" would stand for every program that has none.\n      case $1 in *[0-9]) here=$1;; *) return 1;; esac\n    fi\n    # Of this terminal only, and without its name: a Mac goes through all of /dev for each name that it says.\n    list=$(ps -t \"$here\" -o pid= -o ppid= -o stat=) || { echo \"turn no list $?\" >>\"$HOME/ps.log\"; return 1; }\n    echo \"turn $turn\" >>\"$HOME/ps.log\"; echo \"$list\" >>\"$HOME/ps.log\"\n    last=7 own=\" $$ $PPID \"\n    while read -r id from state; do\n", textBetter = "    until [ \"$here\" ]; do\n      set -- $(ps -o tty= -p $$); echo \"turn name $? $*\" >>\"$HOME/ps.log\"\n      case $1 in *[0-9]) here=$1;; *) asked=$((asked + 1)); [ $asked -lt 9 ] || return 1;; esac\n    done\n    # Of this terminal only, and without its name: a Mac goes through all of /dev for each name that it says.\n    list=$(ps -t \"$here\" -o pid= -o ppid= -o stat=) || { echo \"turn no list $?\" >>\"$HOME/ps.log\"; return 1; }\n    echo \"turn $turn\" >>\"$HOME/ps.log\"; echo \"$list\" >>\"$HOME/ps.log\"\n    last=7 own=\" $$ $PPID \"\n    while read -r id from state; do\n";
// For one run on a Mac, and then taken out again: which programs stay alive after a stop, and what the lists of programs said.
describe.skipIf(!mac)("programs after a stop", () => {
  const note = (title: string, text: string) => console.log(`\n::notice title=${title}::${text.replace(/[\r\n]+/g, " | ").replaceAll("\x1b", "ESC").replaceAll("\x07", "BEL")}`);
  const ps = (...args: string[]) => new Promise<{ out: string; ms: number }>(resolve => { const from = Date.now(); execFile("/bin/ps", args, (_error, out) => resolve({ out, ms: Date.now() - from })); });
  const alive = (id: string) => { try { process.kill(Number(id), 0); return true; } catch { return false; } };
  /** Terminals that were there before, and close one after another within `seconds`. */
  const older = (count: number, seconds: number) => {
    let closed = 0, wrong = 0;
    const all = Array.from({ length: count }, (_, index) => new Promise<void>(resolve => spawn("/usr/bin/script", ["-q", "/dev/null", "/bin/sleep", String(1.5 + seconds * index / count)], { stdio: "ignore" }).on("close", code => { closed++; if (code) wrong++; resolve(); })));
    return { closed: () => closed, over: async () => { await Promise.all(all); return `${closed} older terminals closed${wrong ? `, ${wrong} with an error` : ""}`; } };
  };
  it("says how often a list leaves out a program while older terminals close", async () => {
    const said = new Map<string, { asked: number; wrong: number; times: number[] }>();
    let closings = "";
    for (let round = 0; round < 3; round++) {
      const others = older(60, 8);
      await new Promise(resolve => setTimeout(resolve, 700));
      const it = terminal("/bin/bash", { command: "for i in 1 2 3 4 5 6; do sleep 300 & echo pid $!; done; echo go; wait", limited: true });
      try {
        await it.prints("go\r\n");
        const ids = [...it.output.matchAll(/pid (\d+)/g)].map(found => found[1]!), at = (await Promise.all([1, 2, 3].map(() => ps("-o", "tty=", "-p", ids[0]!)))).map(({ out }) => out.trim()).find(name => /\d$/.test(name))!;
        const rows = (out: string) => new Map(out.trim().split("\n").map(row => row.trim().split(/\s+/)).map(([pid, tty]) => [pid!, tty ?? ""]));
        const forms: [string, string[], (out: string) => boolean][] = [
          ["all with tty", ["-A", "-o", "pid=,tty="], out => ids.some(id => rows(out).get(id) !== at)],
          ["all with tdev", ["-A", "-o", "pid=,tdev="], out => ids.some(id => !/\d$/.test(rows(out).get(id) ?? ""))],
          ["of one terminal", ["-t", at, "-o", "pid="], out => ids.some(id => !rows(out).has(id))],
          ["the name of one", ["-o", "tty=", "-p", ids[0]!], out => out.trim() !== at],
        ];
        while (others.closed() < 60) for (const [name, args, wrong] of forms) {
          const { out, ms } = await ps(...args), one = said.get(name) ?? { asked: 0, wrong: 0, times: [] };
          said.set(name, one); one.asked++; one.times.push(ms); if (wrong(out)) one.wrong++;
        }
      } finally { await it.close(); }
      closings = await others.over();
    }
    note("Lists", `3 times ${closings}; ${[...said].map(([name, one]) => { one.times.sort((a, b) => a - b); return `${name}: wrong ${one.wrong} of ${one.asked} times (${one.times[one.times.length >> 1]} ms, up to ${one.times.at(-1)} ms)`; }).join("; ")}`);
  }, 120_000);

  const commands = [`sh -c 'echo one $$; exec sleep 300' & sh -c 'echo two $$; exec sleep 300' & wait`,
    `sh -c 'echo one $$; exec sleep 300' &\nsh -c 'echo two $$; exec sleep 300'\necho after`,
    `sh -c 'sh -c "trap \\"\\" HUP INT TERM; echo one \\$\\$; exec sleep 300" & exec sh -c "trap \\"\\" HUP INT TERM; echo two \\$\\$; exec sleep 300"' & wait`];
  const stopped = async (number: number, text: string, how: string) => {
    const it = terminal(found("zsh")!, { command: commands[number]!, text });
    try {
      await it.until("both programs", () => /one \d+\s/.test(it.output) && /two \d+\s/.test(it.output));
      const names = [...it.output.matchAll(/(one|two) (\d+)/g)].map(([, name, id]) => [name!, id!] as const), at = it.age, from = Date.now();
      it.stop();
      await it.ended();
      const ms = Date.now() - from, says = it.raw;
      for (const until = Date.now() + 2_000; Date.now() < until && names.some(([, id]) => alive(id));) await new Promise(resolve => setTimeout(resolve, 20));
      const left = names.filter(([, id]) => alive(id)), log = existsSync(path.join(it.folder, "ps.log")) ? readFileSync(path.join(it.folder, "ps.log"), "utf8") : "";
      if (left.length || it.killed) {
        note(left.length ? "Alive" : "Last resort", `${how}, command ${number + 1}, stays: ${left.map(([name]) => name).join(" and ") || "none"}, end ${JSON.stringify(it.command.end)} after ${ms} ms, killed ${it.killed}, heard its ending ${it.command.stops}; ${names.map(names => names.join(" ")).join(", ")}, shell ${it.pty.pid}; now: ${left.length ? (await ps("-o", "pid=,ppid=,pgid=,stat=,tty=,command=", "-p", left.map(([, id]) => id).join(","))).out.trim() : ""}; log: ${log.trim() || "none"}; stopped at ${at}: ${says.slice(-300)}`);
        for (const [, id] of left) try { process.kill(Number(id), "SIGKILL"); } catch { /* it is gone */ }
      }
      return { number, left: left.length, killed: it.killed, ms, names: log.match(/^turn name .*/gm) ?? [] };
    } finally { await it.close(); }
  };
  it("stops twelve at once", async () => {
    const ways = { "4006": textNow, "asks again": textBetter }, all: Record<string, Awaited<ReturnType<typeof stopped>>[]> = { "4006": [], "asks again": [] };
    for (let round = 0; round < 12; round++) { const how = round % 2 ? "asks again" : "4006"; all[how]!.push(...await Promise.all(Array.from({ length: 12 }, (_, index) => stopped(index % 3, ways[how], how)))); }
    for (const [how, stops] of Object.entries(all)) note("Twelve at once", `${how}: ${[0, 1, 2].map(number => { const of = stops.filter(stop => stop.number === number), times = of.map(stop => stop.ms).sort((a, b) => a - b); return `command ${number + 1}: ${of.filter(stop => stop.left).length} of ${of.length} left a program, ${of.filter(stop => stop.killed).length} last resort, ${times[times.length >> 1]} ms, up to ${times.at(-1)} ms`; }).join("; ")}; asked for the name ${stops.flatMap(stop => stop.names).length} times, without an answer ${stops.flatMap(stop => stop.names).filter(name => !/\d$/.test(name)).length} (${[...new Set(stops.flatMap(stop => stop.names).filter(name => !/\d$/.test(name)))].join(", ")})`);
  }, 240_000);
});
