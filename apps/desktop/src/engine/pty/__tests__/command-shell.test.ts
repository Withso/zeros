// Real shells in real terminals. Each shell that this computer has takes part.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { commandShellArgs, stopTerminalCommand, TerminalCommand } from "@zeros/protocol/terminal-command";
import { spawnPty } from "../../host/host-pty";
import { configureInteractiveShell } from "../shell-setup";

// A Mac's own bash and zsh, which its terminals run, before newer ones.
const mac = process.platform === "darwin";
const found = (name: string) => [...(mac ? ["/bin"] : []), ...(process.env.PATH ?? "").split(path.delimiter), "/bin", "/usr/bin"].map(folder => path.join(folder, name)).find(existsSync);
const shells = process.platform === "win32" ? [] : ["bash", "zsh", "fish"].flatMap(name => found(name) ?? []);
const root = realpathSync(mkdtempSync(path.join(tmpdir(), "zeros-command-shell-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function home(files: Record<string, string> = {}): string {
  const folder = mkdtempSync(path.join(root, "home-"));
  mkdirSync(path.join(folder, ".config/fish"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(folder, name), text);
  return folder;
}

const token = "0f".repeat(16);

function terminal(shell: string, options: { command?: string; home?: string } = {}) {
  const folder = options.home ?? home();
  const env: Record<string, string> = { HOME: folder, PATH: "/usr/bin:/bin", TERM: "xterm-256color", LANG: mac ? "en_US.UTF-8" : "C.UTF-8", USER: "person", SHELL: shell };
  const args = ["-l"];
  configureInteractiveShell(shell, args, env);
  const command = new TerminalCommand(token);
  let killed = false;
  const pty = spawnPty(shell, options.command === undefined ? args : commandShellArgs(shell, args, options.command, token, { prompt: env.PROMPT_COMMAND })!,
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
    stop() { stopTerminalCommand(command, { signal: () => { process.kill(pty.pid, "SIGTERM"); }, write: data => pty.write(data), kill: () => { killed = true; process.kill(-pty.pid, "SIGKILL"); } }); },
    async close() { if (closed !== undefined) return;
      // What was typed last is still on its way, and must not reach a terminal that opens next.
      await new Promise(resolve => setTimeout(resolve, 50));
      try { process.kill(pty.pid, "SIGKILL"); } catch { /* it is gone */ } await until("the shell's exit", () => closed !== undefined); },
  };
}

async function run(shell: string, command: string, options: { home?: string; during?: (it: ReturnType<typeof terminal>) => Promise<void> } = {}) {
  const it = terminal(shell, { command, home: options.home });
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
      const codes = fish ? { "exit -1": 255, "function f; return -1; end; f": 255, "sh -c 'exit 200'": 200 }
        : { "exit -1": 255, "exit 1000": 232, "exit 256": 0, "f() { return -1; }; f": 255, "sh -c 'exit 200'": 200 };
      for (const [command, exitCode] of Object.entries(codes)) expect({ command, ...await run(shell, command) }).toMatchObject({ command, exitCode });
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

    it("stops every line at once, also when the program takes Ctrl+C itself", async ({ expect }) => {
      const stop = (text: string) => async (it: ReturnType<typeof terminal>) => { await it.prints(text); await new Promise(resolve => setTimeout(resolve, 100)); it.stop(); };
      expect(await run(shell, "echo go; sleep 30\necho after", { during: stop("go\r\n") })).toMatchObject({ output: "go\n^C", stopped: true });
      const polite = await run(shell, `sh -c 'trap "echo bye; exit 0" INT; echo serving; while :; do sleep 0.1; done'\necho after`, { during: stop("serving\r\n") });
      expect(polite).toMatchObject({ stopped: true, output: expect.stringContaining("bye") });
      expect(polite.output).not.toContain("after");
      const asks = await run(shell, "echo go; read answer\necho after >after.txt", { during: stop("go\r\n") });
      expect(asks).toMatchObject({ exitCode: 130, stopped: true });
      expect(existsSync(path.join(asks.folder, "after.txt"))).toBe(false);
      // Its own word for Ctrl+C is heard, and what comes after it doesn't go on.
      const own = await run(shell, fish ? "function mine --on-signal INT; echo mine; end; echo go; sleep 30\nsleep 30\necho later" : "trap 'echo mine' INT; echo go; sleep 30\nsleep 30\necho later", { during: stop("go\r\n") });
      expect(own).toMatchObject({ stopped: true });
      expect(own.output).not.toContain("later");
      const loop = await run(shell, fish ? "while true; echo turn; sleep 0.1; end" : "while true; do echo turn; sleep 0.1; done", { during: stop("turn\r\n") });
      expect(loop.stopped).toBe(true);
    });

    it("ends everything that a stopped command started, wherever it was started from", async ({ expect }) => {
      const alive = (id: string) => { try { process.kill(Number(id), 0); return true; } catch { return false; } };
      const wait = fish ? "&; wait" : "& wait";
      for (const command of [
        `sh -c 'echo one $$; exec sleep 300' ${fish ? "&;" : "&"} sh -c 'echo two $$; exec sleep 300' ${wait}`,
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
      expect(await run(shell, "exec sh -c 'echo replaced; exit 4'")).toMatchObject({ output: "replaced\n", exitCode: 4 });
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
      expect(await run(shell, "trap 'echo cleanup' EXIT\necho body")).toMatchObject({ output: "body\ncleanup\n", exitCode: 0 });
    });
  });
}

it("has a shell to try", () => { expect(shells.length > 0 || process.platform === "win32").toBe(true); });
