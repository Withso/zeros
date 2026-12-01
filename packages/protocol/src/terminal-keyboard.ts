interface KeyboardTerminal {
  buffer: { active: { type: "normal" | "alternate" } };
  parser: {
    registerCsiHandler(
      id: { prefix: string; final: string },
      handler: (params: (number | number[])[]) => boolean,
    ): { dispose(): void };
    registerEscHandler(id: { final: string }, handler: () => boolean): { dispose(): void };
    registerOscHandler(id: number, handler: (data: string) => boolean): { dispose(): void };
  };
  write(data: string, callback: () => void): void;
}

const DISAMBIGUATE = 1;
const MAX_STACK_DEPTH = 32;

export const TERMINAL_PROMPT_MARK_COMMAND = "printf '\\033]133;A\\007'";

function serializeScreen({ flags, stack }: { flags: number; stack: number[] }): string {
  if (!flags && !stack.length) return "";
  const [base, ...pushed] = [...stack, flags];
  return `\x1b[=${base}u` + pushed.map((value) => `\x1b[>${value}u`).join("");
}

export function registerTerminalKeyboard(term: KeyboardTerminal, reply?: (data: string) => void) {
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
      reply?.(`\x1b[?${active().flags}u`);
      return true;
    }),
    term.parser.registerEscHandler({ final: "c" }, () => {
      reset();
      return false;
    }),
    term.parser.registerOscHandler(133, (data) => {
      // Fish advertises its own keyboard mode before its annotated prompt mark.
      if (data === "A") reset();
      return false;
    }),
  ];

  return {
    shiftEnterSequence: () => (active().flags & DISAMBIGUATE) !== 0 ? "\x1b[13;2u" : undefined,
    resetAfterOutput: () => term.write("", reset),
    // Restore both stacks before drawing either screen. The grid serializer
    // puts the cursor and active screen back after this prelude.
    serialize: () => {
      const alt = serializeScreen(alternate);
      return serializeScreen(normal) + (alt ? `\x1b[?47h${alt}\x1b[?47l` : "");
    },
    dispose: () => handles.forEach((handle) => handle.dispose()),
  };
}
