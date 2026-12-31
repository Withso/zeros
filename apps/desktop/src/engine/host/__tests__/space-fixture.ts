import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import type { DoorOptions } from "../space/door";
import type { JobOptions, Space, SpaceOptions, SpaceProblem } from "../space/space";
import type { EndedFor } from "../space/watch";
import { HostSpaces, type HostSpacesDeps } from "../spaces";

/** Spaces that are only noted down: what each job was asked, and an end to every one of them. */
export function notedSpaces(root: string, checkout: string, { stoppable = true, ...deps }: Partial<HostSpacesDeps> & { stoppable?: boolean } = {}) {
  const asked: SpaceOptions[] = [];
  const log: string[] = [], doors: DoorOptions[] = [], jobs: { argv: readonly string[]; options: JobOptions; exit(code: number | null): void; typed: string[] }[] = [];
  let ended!: (space: Space, why: EndedFor) => void, problem: SpaceProblem | null = null;
  const live: Space[] = [];
  const hooks: { onOpen?: () => void } = {};
  const host = new HostSpaces({
    root, runtimeDir: () => mkdtempSync(join(root, "sockets-")), bwrap: () => "/usr/bin/bwrap", setting: () => ({ names: ["packages.example.com"], tools: [] }), problems: () => problem ? [problem] : [],
    groups: () => ({ controllers: [], path: "", group: name => ({ path: name, prefix: [] }), close: async () => { log.push("groups closed"); } }),
    door: async (_, options) => { doors.push(options!); return { close: () => { log.push("door closed"); } }; },
    pages: async path => ({ path, call: async () => "failed", close: () => {} }),
    watch: (_, __, options) => { ended = options.ending as unknown as typeof ended; return { stop: () => { log.push("watch stopped"); } }; },
    open: async options => {
      asked.push(options);
      hooks.onOpen?.();
      log.push("opens " + options.folder.split("/").at(-1));
      mkdirSync(join(options.folder, "home"), { recursive: true });
      const running = new Set<(code: number | null) => void>();
      let over!: (code: number) => void, gone = false;
      const space = {
        ended: new Promise<number>(done => { over = done; }),
        start(argv: readonly string[], options: JobOptions) {
          let done!: (end: { code: number | null; out: string }) => void;
          const exit = (code: number | null) => { running.delete(exit); done({ code, out: "" }); }, typed: string[] = [];
          running.add(exit);
          jobs.push({ argv, options, exit, typed });
          return { over: new Promise(resolve => { done = resolve; }), out: "", stop: () => { if (stoppable) exit(-9); }, write: (text: string) => typed.push(text), resize() {} };
        },
        async end() { if (gone) return true; gone = true; log.push("ends"); for (const exit of [...running]) exit(null); over(0); return true; },
      } as unknown as Space;
      live.push(space);
      return space;
    }, ...deps,
  });
  const terminal = (native = "blue-fox", account = "one", authorized = () => true) => {
    const pty = host.shell(native, account)(checkout, { cols: 80, rows: 24 }, authorized), seen = { text: "", exits: 0 };
    pty.onData(text => { seen.text += text; });
    pty.onExit(() => { seen.exits++; });
    return { pty, seen };
  };
  return { host, log, options: asked, set onOpen(hear: () => void) { hooks.onOpen = hear; }, doors, jobs, live, terminal, ended: (space: Space, why: EndedFor) => ended(space, why), setProblem: (next: SpaceProblem | null) => { problem = next; } };
}
