// Real shells in real terminals. Each shell that this computer has takes part.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { stopTerminalCommand, TerminalCommand } from "@zeros/protocol/terminal-command";
import { TERMINAL_PROMPT_MARK_COMMAND } from "@zeros/protocol/terminal-keyboard";
import { commandShellLaunch, endCommandPrograms, shellQuote, TERMINAL_COMMAND_STOP_KEY, TERMINAL_COMMAND_STOP_SIGNAL } from "@zeros/protocol/terminal-command-shell";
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

const alive = (id: string | number) => { try { process.kill(Number(id), 0); return true; } catch { return false; } };
/** The numbers that programs said after `name`. */
const numbers = (text: string, name: string) => [...text.matchAll(new RegExp(`(?:${name}) (\\d+)\\s`, "g"))].map(found => found[1]!);
/** Nothing is read, and no timer comes, for so long. */
const block = (ms: number) => { for (const until = Date.now() + ms; Date.now() < until;); };
const busyFor = async (ms: number) => { await new Promise(resolve => setImmediate(resolve)); block(ms); };

const inBytes = (text: string) => [...Buffer.from(text)].map(byte => `\\x${byte.toString(16)}`).join("");

/** `limited`: a bash without files. On Linux nothing outside can signal it. `closed`: our own words can't open /dev/tty.
 * `blind`: nor see which programs run there. */
function terminal(shell: string, options: { command?: string; home?: string; limited?: boolean; closed?: boolean; blind?: boolean; env?: Record<string, string> } = {}) {
  const folder = options.home ?? home();
  const env: Record<string, string> = { HOME: folder, PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: mac ? "en_US.UTF-8" : "C.UTF-8", USER: "person", SHELL: shell, ...options.env };
  const args = options.limited ? ["--noprofile", "--norc", "-i"] : ["-l"];
  configureInteractiveShell(shell, args, env);
  const command = new TerminalCommand(token);
  let killed = false;
  const launch = options.command === undefined ? { file: shell, args } : commandShellLaunch(shell, args, options.command, token, { stopKey: options.limited && linux })!;
  for (const [from, to] of [...options.closed ? [["/dev/tty", "/dev/no/tty"]] : [], ...options.blind ? [["/proc/$$/stat", "/proc/$$/none"], ["ps -o tty=", "ps -o none="]] : []].map(pair => pair.map(inBytes))) {
    if (!launch.args.some(arg => arg.includes(from!))) throw new Error("our own words are others");
    launch.args = launch.args.map(arg => arg.replaceAll(from!, () => to!));
  }
  const pty = spawnPty(launch.file, launch.args,
    { cwd: folder, env, cols: 100, rows: 30, name: "xterm-256color" });
  let shown = "", output = "", closed: number | undefined;
  const waiting = new Set<() => void>();
  const changed = () => { for (const look of waiting) look(); };
  const take = (parts: ReturnType<TerminalCommand["read"]>) => {
    for (const part of parts) if (part.end === undefined) { shown += part.data; if (part.command) output += part.data; }
    changed();
  };
  pty.onData(data => {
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
    pty, command, folder, until,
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
    stop() { stopTerminalCommand(command, { signal: () => { if (options.limited && linux) pty.write(TERMINAL_COMMAND_STOP_KEY); else try { process.kill(pty.pid, TERMINAL_COMMAND_STOP_SIGNAL); } catch { /* it is over */ } }, write: data => pty.write(data), rest: before => endCommandPrograms(pty.pid, before), kill: () => { killed = true; endTerminalPrograms(pty.pid); } }); },
    async close() { if (closed !== undefined) return;
      // What was typed last is still on its way, and must not reach a terminal that opens next.
      await new Promise(resolve => setTimeout(resolve, 50));
      endTerminalPrograms(pty.pid); await until("the shell's exit", () => closed !== undefined); },
  };
}

// The Mac's bash 3.2 can report a child job-control race even when the program runs successfully.
function commandOutput(output: string, macBash: boolean) {
  return macBash ? output.replace(/^bash: child setpgid \(\d+ to \d+\): Operation not permitted\n/gm, "") : output;
}

it("compares command output ignoring only complete Mac bash job-control warnings", () => {
  const warning = "bash: child setpgid (7445 to 7445): Operation not permitted\n";
  const output = warning + "did\n" + warning + "cleaned\nbash: Operation not permitted\n";
  expect(commandOutput(output, true)).toBe("did\ncleaned\nbash: Operation not permitted\n");
  expect(commandOutput(output, false)).toBe(output);
  expect(commandOutput("prefix " + warning, true)).toBe("prefix " + warning);
});

async function run(shell: string, command: string, options: { home?: string; limited?: boolean; during?: (it: ReturnType<typeof terminal>) => Promise<void> } = {}) {
  const it = terminal(shell, { command, home: options.home, limited: options.limited });
  try {
    await options.during?.(it);
    await it.ended();
    const output = commandOutput(it.output, mac && path.basename(shell) === "bash");
    return { output, ...it.command.end, state: it.command.state, killed: it.killed, folder: it.folder };
  } finally { await it.close(); }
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
      const restarted = await run(shell, "pkill -f 'next dev'; echo restarted");
      expect(restarted).toMatchObject({ output: "restarted\n", exitCode: 0 });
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
        // At its prompt fish still waits for an answer from the terminal, which the key would throw away. It has it once it takes a letter.
        await it.until("the prompt", () => /[$%#>] /.test(it.shown.slice(it.shown.indexOf("go\r\n"))));
        const prompt = it.shown.length;
        it.pty.write("Q");
        await it.until("a letter at the prompt", () => it.shown.slice(prompt).includes("Q"));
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
          await it.until("both programs", () => numbers(it.output, "one|two").length === 2);
          const programs = numbers(it.output, "one|two");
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

    it("ends what runs in the background however long the program in front takes, and however busy the app is", async ({ expect }) => {
      for (const [tidies, busy] of [[0.3, 0], [0, 700], [0.3, 700]] as const) {
        const it = terminal(shell, { command: `cd /usr; sh -c 'echo one $$; exec sleep 300' &\nsh -c 'trap "sleep ${tidies}; trap - INT; kill -INT $$" INT; echo two $$; while :; do sleep 0.05; done'\necho after` });
        try {
          await it.until("both programs", () => numbers(it.output, "one|two").length === 2);
          it.stop();
          await busyFor(busy);
          await it.ended();
          await expect.poll(() => numbers(it.output, "one|two").filter(alive), { timeout: 5_000, message: `${tidies} s, busy for ${busy} ms` }).toEqual([]);
          expect({ tidies, busy, end: it.command.end, killed: it.killed, heard: it.command.stops }).toMatchObject({ tidies, busy, end: { exitCode: 130, stopped: true }, killed: false });
          expect(it.output).not.toContain("after");
          it.pty.write("trap; echo still-$PWD\r");
          await it.prints("still-/usr");
          expect(it.shown).not.toContain("programs()");
        } finally { await it.close(); }
      }
    });

    it("leaves what ran in the terminal before the command, with what that starts later", async ({ expect }) => {
      // The second one starts while the command runs already.
      const file = `sh -c 'echo early $$; sleep 1.5; sh -c "echo early \\$\\$; exec sleep 300"; echo it went on' &\n`;
      const files = home({ ".bash_profile": file, ".zshrc": file, ".config/fish/config.fish": file });
      const command = (then: string) => `sh -c 'echo one $$; exec sleep 300' &\nsh -c '${then}'`;
      for (const [text, busy] of [
        [command('echo two $$; exec sleep 300'), 0],
        // The shell takes the key for the person's own.
        [command('trap "sleep 0.3; trap - INT; kill -INT $$" INT; echo two $$; while :; do sleep 0.05; done'), 700],
      ] as const) {
        const it = terminal(shell, { command: text, home: files });
        try {
          await it.until("all programs", () => numbers(it.output, "one|two").length === 2 && numbers(it.shown, "early").length === 2);
          it.stop();
          await busyFor(busy);
          await it.ended();
          await expect.poll(() => numbers(it.output, "one|two").filter(alive), { timeout: 5_000, message: text }).toEqual([]);
          expect(numbers(it.shown, "early").filter(alive)).toHaveLength(2);
          expect(it.command.end).toEqual({ exitCode: 130, stopped: true });
          it.pty.write("echo still-$PWD\r");
          await it.prints(`still-${it.folder}`);
          expect(it.shown).not.toContain("it went on");
        } finally { await it.close(); }
      }
    });

    it("ends what a command left that was over just as it was stopped, and nothing that comes after it", async ({ expect }) => {
      const it = terminal(shell, { command: `sh -c 'trap "" TERM; echo one $$; exec sleep 300' &\nsh -c 'echo two $$; while [ ! -e go ]; do sleep 0.05; done'` });
      try {
        await it.until("both programs", () => numbers(it.output, "one|two").length === 2);
        // The end is said, and not read yet.
        writeFileSync(path.join(it.folder, "go"), "");
        for (const until = Date.now() + 5_000; alive(numbers(it.output, "two")[0]!) && Date.now() < until;);
        block(300);
        it.stop();
        await it.ended();
        expect(it.command.end).toEqual({ exitCode: 0, stopped: true });
        it.pty.write("sh -c 'echo next $$; exec sleep 300'\r");
        await expect.poll(() => numbers(it.output, "one").filter(alive), { timeout: 5_000 }).toEqual([]);
        await it.until("the next program", () => numbers(it.shown, "next").length === 1);
        expect(numbers(it.shown, "next").filter(alive)).toHaveLength(1);
      } finally { await it.close(); }
    });

    it("hears of a stop once, and is deaf to it from there on", async ({ expect }) => {
      // They take a second to end. Where the shell can't see what runs there, it waits for what it started itself.
      const slow = (name: string) => `sh -c 'trap "sleep 1; exit" TERM; echo ${name} $$; while :; do sleep 0.05; done'`;
      for (const blind of [false, true]) {
        const it = terminal(shell, { command: `cd /usr; ${slow("one")} &\nsh -c 'echo two $$; exec sleep 300'\necho after`, blind });
        let again: ReturnType<typeof setInterval> | undefined;
        try {
          await it.until("both programs", () => numbers(it.output, "one|two").length === 2);
          it.stop();
          again = setInterval(() => { if (!it.command.end) process.kill(it.pty.pid, TERMINAL_COMMAND_STOP_SIGNAL); }, 5);
          await it.ended();
          expect({ blind, left: numbers(it.output, "one|two").filter(alive), end: it.command.end, killed: it.killed, heard: it.command.stops })
            .toEqual({ blind, left: [], end: { exitCode: 130, stopped: true }, killed: false, heard: true });
          expect(it.output).not.toContain("after");
          // A program that it starts now has its own way with the signal.
          it.pty.write("sh -c 'kill -USR2 $$; echo not this'; echo still-$PWD\r");
          await it.prints("still-/usr");
          expect(it.shown).not.toMatch(/^not this/m);
        } finally { clearInterval(again); await it.close(); }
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

  it("hears the key again where the program in front took the first one", async ({ expect }) => {
    const it = terminal(bash, { command: `sh -c 'echo one $$; exec sleep 300' &\nsh -c 'trap "" TSTP; trap "trap - INT; kill -INT $$" INT; echo two $$; while :; do sleep 0.05; done'\necho after`, limited: true });
    try {
      await it.until("both programs", () => numbers(it.output, "one|two").length === 2);
      it.stop();
      await it.ended();
      expect({ left: numbers(it.output, "one|two").filter(alive), end: it.command.end, killed: it.killed }).toEqual({ left: [], end: { exitCode: 130, stopped: true }, killed: false });
      it.pty.write("jobs; echo still''-here\r");
      await it.prints("still-here");
      expect(it.shown).not.toMatch(/after|trap ""|Stopped/);
    } finally { await it.close(); }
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

it("knows what ran before a command also where the numbers of programs start again", async () => {
  const it = terminal(shells[0]!);
  try {
    it.pty.write("sh -c 'echo one $$; exec sleep 300' & sh -c 'echo two $$; exec sleep 300' &\r");
    await it.until("both programs", () => numbers(it.shown, "one|two").length === 2);
    const [one, two] = numbers(it.shown, "one|two").map(Number) as [number, number], sleeps = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    // From a shell with a high number to a program with a low one, both ran before.
    endCommandPrograms(it.pty.pid, 1);
    await sleeps(700);
    expect([one, two].filter(alive)).toEqual([one, two]);
    endCommandPrograms(it.pty.pid, Math.min(one, two));
    await expect.poll(() => [one, two].filter(alive)).toEqual([Math.min(one, two)]);
    endCommandPrograms(it.pty.pid);
    await expect.poll(() => [one, two].filter(alive)).toEqual([]);
    expect(alive(it.pty.pid)).toBe(true);
  } finally { await it.close(); }
});

it("has a shell to try", () => { expect(shells.length > 0 || process.platform === "win32").toBe(true); });
