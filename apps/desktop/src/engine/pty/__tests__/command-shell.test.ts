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
  pty.onExit(({ exitCode }) => { closed = exitCode; take(command.closed(exitCode)); });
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
    ended: () => until("the end of the command", () => !!command.end),
    prints: (text: string) => until(`"${text}"`, () => shown.includes(text)),
    /** As the owner of the shell does it. */
    stop() { stopTerminalCommand(command, { signal: () => { process.kill(pty.pid, "SIGTERM"); }, write: data => pty.write(data), kill: () => { throw new Error("Ctrl+C didn't end it"); } }); },
    async close() { if (closed !== undefined) return; try { process.kill(pty.pid, "SIGKILL"); } catch { /* it is gone */ } await until("the shell's exit", () => closed !== undefined); },
  };
}

async function run(shell: string, command: string, options: { home?: string; during?: (it: ReturnType<typeof terminal>) => Promise<void> } = {}) {
  const it = terminal(shell, { command, home: options.home });
  try { await options.during?.(it); await it.ended(); return { output: it.output, ...it.command.end, state: it.command.state }; }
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
      const stop = (text: string) => async (it: ReturnType<typeof terminal>) => { await it.prints(text); it.stop(); };
      expect(await run(shell, "echo go; sleep 30\necho after", { during: stop("go\r\n") })).toMatchObject({ output: "go\n^C", stopped: true });
      const polite = await run(shell, `sh -c 'trap "echo bye; exit 0" INT; echo serving; while :; do sleep 0.1; done'\necho after`, { during: stop("serving\r\n") });
      expect(polite).toMatchObject({ stopped: true, output: expect.stringContaining("bye") });
      expect(polite.output).not.toContain("after");
      const loop = await run(shell, fish ? "while true; echo turn; sleep 0.1; end" : "while true; do echo turn; sleep 0.1; done", { during: stop("turn\r\n") });
      expect(loop.stopped).toBe(true);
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
