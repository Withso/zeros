import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const launches = vi.hoisted(() => [] as Array<{ shell: string; args: string[] }>);
vi.mock("../pty-host-client", () => ({
  disposePtyHost: () => undefined,
  spawnPtyViaHost: (launch: { shell: string; args: string[] }) => {
    launches.push({ shell: launch.shell, args: launch.args });
    return {};
  },
}));

import { createNodePtyShell } from "../node-pty-spawn";

describe("createNodePtyShell with a fish login shell", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-fish-"));
  const fish = path.join(dir, "fish");
  fs.writeFileSync(fish, "");

  afterEach(() => {
    launches.length = 0;
    vi.unstubAllEnvs();
  });

  it("runs Setup and Run scripts in a POSIX shell but keeps terminals on fish", () => {
    vi.stubEnv("SHELL", fish);
    const base = { cwd: dir, cols: 80, rows: 24, env: { PATH: "/fish/bin" } };
    createNodePtyShell({ ...base, command: "if [ -f .env ]; then :; fi", repositoryScript: true, noInput: true });
    createNodePtyShell({ ...base, command: "pnpm dev", interactive: true, repositoryScript: true });
    createNodePtyShell(base);

    const scriptShell = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
    expect(launches[0]?.shell).toMatch(new RegExp(`^(?:${scriptShell}|/bin/sh)$`));
    expect(launches[0]?.args).toEqual(["-c", "exec </dev/null\nif [ -f .env ]; then :; fi"]);
    expect(launches[1]?.args).toEqual(["-c", "pnpm dev"]);
    expect(launches[2]?.shell).toBe(fish);
    expect(launches[2]?.args[0]).toBe("-l");
  });
});
