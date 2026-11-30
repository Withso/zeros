import type { Terminal } from "@xterm/xterm";

const DISAMBIGUATE = 1;
const MAX_STACK_DEPTH = 32;

export function registerTerminalKeyboard(term: Terminal, reply: (data: string) => void) {
  const normal = { flags: 0, stack: [] as number[] };
  const alternate = { flags: 0, stack: [] as number[] };
  const active = () => term.buffer.active.type === "alternate" ? alternate : normal;
  const reset = () => {
    for (const screen of [normal, alternate]) {
      screen.flags = 0;
      screen.stack.length = 0;
    }
  };
  const handles = [
    term.parser.registerCsiHandler({ prefix: ">", final: "u" }, ([flags]) => {
      if (typeof flags !== "number") return false;
      const screen = active();
      if (screen.stack.length === MAX_STACK_DEPTH) screen.stack.shift();
      screen.stack.push(screen.flags);
      screen.flags = flags & DISAMBIGUATE;
      return true;
    }),
    term.parser.registerCsiHandler({ prefix: "<", final: "u" }, ([count]) => {
      if (typeof count !== "number") return false;
      const screen = active();
      const index = screen.stack.length - (count || 1);
      screen.flags = screen.stack[index] ?? 0;
      screen.stack.length = Math.max(0, index);
      return true;
    }),
    term.parser.registerCsiHandler({ prefix: "=", final: "u" }, ([flags, mode]) => {
      if (typeof flags !== "number") return false;
      const screen = active();
      const supported = flags & DISAMBIGUATE;
      switch (mode ?? 1) {
        case 0:
        case 1: screen.flags = supported; break;
        case 2: screen.flags |= supported; break;
        case 3: screen.flags &= ~supported; break;
      }
      return true;
    }),
    term.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
      reply(`\x1b[?${active().flags}u`);
      return true;
    }),
    term.parser.registerEscHandler({ final: "c" }, () => {
      reset();
      return false;
    }),
  ];

  return {
    disambiguates: () => (active().flags & DISAMBIGUATE) !== 0,
    resetAfterOutput: () => term.write("", reset),
    dispose: () => handles.forEach((handle) => handle.dispose()),
  };
}
