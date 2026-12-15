import { describe, expect, it } from "vitest";

import {
  appBundleName,
  describeProcess,
  isZerosBundle,
  normalizeWorkspaceLabels,
  sanitizeCommandLine,
  withWorkspaceLabels,
} from "../process-labels";

const APP = "/Applications/Zeros.app/Contents/MacOS/Zeros";

function label(command: string, args: string | null, isEngine = false) {
  return describeProcess({ command, args, isEngine, appExecutable: APP });
}

describe("describeProcess", () => {
  it("names Zeros hosts that re-run the app binary as Node by their script", () => {
    expect(
      label(APP, `${APP} /Applications/Zeros.app/Contents/Resources/pty-host.cjs`),
    ).toEqual({ name: "Terminal host", kind: "helper" });
    expect(
      label(APP, `${APP} /Applications/Zeros.app/Contents/Resources/cursor-host.cjs`),
    ).toEqual({ name: "Cursor", kind: "agent" });
    expect(
      label(APP, `${APP} /x/host-process-supervisor.mjs --pending /y -- /z/claude`),
    ).toEqual({ name: "Agent supervisor", kind: "helper" });
    expect(label(APP, `${APP} /x/some-helper.cjs`)).toEqual({
      name: "some-helper",
      kind: "helper",
    });
  });

  it("names agent runtimes and the engine", () => {
    expect(label("/Applications/Zeros.app/Contents/Resources/claude", "claude --output-format stream-json")).toEqual({ name: "Claude Code", kind: "agent" });
    expect(label("/x/codex-runtime/bin/codex", "codex app-server")).toEqual({ name: "Codex", kind: "agent" });
    expect(label("/x/zeros-engine", null, true)).toEqual({ name: "Engine", kind: "sidecar" });
  });

  it("names interpreter-run tools by package or script, with readable subcommands", () => {
    expect(label("node", "node /w/node_modules/.bin/../typescript/bin/tsc --noEmit").name).toBe("tsc");
    expect(label("node", "node node_modules/vitest/vitest.mjs run --config vitest.config.ts").name).toBe("vitest run");
    expect(label("node", "node /w/node_modules/vite/bin/vite.js build").name).toBe("vite build");
    expect(label("node", "node /opt/homebrew/lib/node_modules/pnpm/bin/pnpm.cjs typecheck").name).toBe("pnpm typecheck");
    expect(
      label("node", "node --experimental-import-meta-resolve --require /w/node_modules/vitest/suppress.cjs /w/node_modules/vitest/dist/workers/forks.js").name,
    ).toBe("vitest worker");
    expect(label("node", "node scripts/check-ui-consistency.mjs --prune").name).toBe("check-ui-consistency");
    expect(label("node", "node -e console.log(1)").name).toBe("node");
    expect(label("/bin/zsh", "/bin/zsh -lc pnpm typecheck").name).toBe("zsh");
    // Without argv the executable basename remains.
    expect(label("/usr/bin/git", null).name).toBe("git");
  });

  it("bounds and cleans labels", () => {
    const long = `node /w/${"a".repeat(200)}.js`;
    expect(label("node", long).name.length).toBeLessThanOrEqual(60);
    expect(label("bad\u0007name", null).name).toBe("bad name");
  });
});

describe("sanitizeCommandLine", () => {
  const HOME = "/Users/alice";
  it("removes credentials, header and env values, and URL userinfo", () => {
    const clean = sanitizeCommandLine(
      `codex app-server -c mcp_servers.d.url="http://127.0.0.1:5/mcp" -c mcp_servers.d.http_headers={ "X-Zeros-Key" = "s3cr3tvalue" } -c mcp_servers.d.env={ A = "b" } --token abc123 --api-key=xyz git -c http.extraheader=AUTHORIZATION:basic_abc https://user:pass@example.com/repo GITHUB_TOKEN=ghp_${"a".repeat(36)}`,
      HOME,
    );
    expect(clean).not.toContain("s3cr3tvalue");
    expect(clean).not.toContain("abc123");
    expect(clean).not.toContain("xyz");
    expect(clean).not.toContain("basic_abc");
    expect(clean).not.toContain("user:pass");
    expect(clean).not.toContain("ghp_");
    expect(clean).toContain("mcp_servers.d.url=");
    expect(clean).toContain("https://[redacted]@example.com/repo");
  });

  it("replaces the home directory, strips control characters and truncates", () => {
    expect(sanitizeCommandLine(`node ${HOME}/zeros/x.js\u0000 a`, HOME)).toBe(
      "node ~/zeros/x.js a",
    );
    const long = sanitizeCommandLine(`node ${"x".repeat(1_000)}`, HOME);
    expect(long.length).toBe(400);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("Zeros bundle detection", () => {
  it("matches release-channel bundles only", () => {
    expect(appBundleName("/Applications/Zeros Alpha.app/Contents/MacOS/Zeros Alpha")).toBe("Zeros Alpha");
    expect(isZerosBundle("Zeros")).toBe(true);
    expect(isZerosBundle("Zeros Dev")).toBe(true);
    expect(isZerosBundle("Zeroscope")).toBe(false);
    expect(isZerosBundle("Zeros Helper (Renderer)")).toBe(false);
    expect(isZerosBundle(null)).toBe(false);
  });
});

describe("workspace labels", () => {
  const row = (pid: number, parentPid: number | null, name: string, kind: "agent" | "helper" | "process" | "sidecar", terminal = false) =>
    ({ pid, parentPid, name, kind, terminal });

  it("names the workspace on two otherwise identical agent rows", () => {
    const labels = normalizeWorkspaceLabels([
      { pid: 20, workspace: "w-310 · zeros" },
      { pid: 30, workspace: "w-311 · zeros" },
      { pid: 40, workspace: "w-312 · zeros" },
    ]);
    const rows = withWorkspaceLabels([
      row(10, null, "Engine", "sidecar"),
      row(20, 10, "Agent supervisor", "helper"),
      row(21, 20, "Claude Code", "agent"),
      row(22, 21, "vitest run", "process"),
      row(30, 10, "Claude Code", "agent"),
      row(40, 10, "zsh", "process", true),
      row(41, 40, "vitest run", "process", true),
    ], labels);
    expect(rows.map((r) => r.name)).toEqual([
      "Engine",
      "Agent supervisor",
      "Claude Code · w-310 · zeros",
      "vitest run",
      "Claude Code · w-311 · zeros",
      "zsh · w-312 · zeros",
      "vitest run",
    ]);
  });

  it("keeps the same rows when there are no labels", () => {
    const rows = [row(1, null, "Claude Code", "agent")];
    expect(withWorkspaceLabels(rows, new Map())).toBe(rows);
  });

  it("drops anything that is not a short workspace label", () => {
    expect([...normalizeWorkspaceLabels([
      { pid: 1, workspace: "w-1 · zeros" },
      { pid: 2, workspace: "/Users/someone/zeros" },
      { pid: 3, workspace: "Fix login redirect" },
      { pid: -4, workspace: "w-4" },
      { pid: 5, workspace: "w-5" },
      null,
    ])]).toEqual([[1, "w-1 · zeros"], [5, "w-5"]]);
    expect(normalizeWorkspaceLabels("w-1").size).toBe(0);
  });
});
