import { copyFileSync, existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internalHostCursorFiles } from "../../../../../../scripts/internal-host-runtimes.mjs";
import type { CursorHostFiles } from "../../agents/adapters/cursor-sdk/host/host-client";
import { closeState, setStateRootForTesting } from "../../git/state";
import { hostSessions, hostSupervisorScript, HostCursorFilesMissingError, HostPackageIncompleteError } from "../agent-gateway";
import type { HostSessionEvents } from "../agent-sessions";
import { CredentialTripwire } from "../credential-tripwire";
import type { HostCredentialTripwire } from "../credential-sources";
import { hostCursorFiles, missingHostCursorFile } from "../host-cursor-files";

/**
 * A host names every file its Cursor sessions run: in a package, the signed
 * files beside its engine. A package built with Cursor that lacks one doesn't
 * start, and a session never finds one through the environment instead.
 */
let root: string;
const stops: Array<() => Promise<void>> = [];
const tripwire = () => new CredentialTripwire(() => {}) as unknown as HostCredentialTripwire;
const names = internalHostCursorFiles();

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-host-cursor-")));
  vi.stubEnv("ZEROS_USER_SETTINGS_DIR", path.join(root, "settings"));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "data"));
  setStateRootForTesting(path.join(root, "state"));
});

afterEach(async () => {
  await Promise.all(stops.splice(0).map(stop => stop()));
  closeState();
  setStateRootForTesting(null);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await chmod(root, 0o700);
  for (const entry of await readdir(root, { withFileTypes: true, recursive: true }))
    if (entry.isDirectory()) await chmod(path.join(entry.parentPath, entry.name), 0o700);
  await rm(root, { recursive: true, force: true });
});

/** A host package folder holding Cursor's files, each a copy of what a checkout runs, less `without`. */
async function packageFolder(without?: keyof typeof names): Promise<CursorHostFiles> {
  const source = hostCursorFiles()!;
  const dir = path.join(root, "package");
  await mkdir(dir, { recursive: true });
  const files: CursorHostFiles = {
    script: path.join(dir, names.script), runtime: process.execPath, sdkEntry: source.sdkEntry,
    ripgrep: path.join(dir, names.ripgrep), sandbox: path.join(dir, names.sandbox),
  };
  for (const key of ["script", "ripgrep", "sandbox"] as const)
    if (key !== without) copyFileSync(source[key] ?? source.ripgrep, files[key]!);
  return files;
}

describe("the files a host's Cursor sessions run", () => {
  it("in a checkout: the session host's source and the installed SDK's own files", () => {
    const files = hostCursorFiles()!;
    expect(files.script).toBe(path.resolve(__dirname, "..", "..", "agents", "adapters", "cursor-sdk", "host", "cursor-host.cjs"));
    expect(files.runtime).toBe(process.execPath);
    expect(path.basename(files.ripgrep)).toMatch(/^rg(\.exe)?$/);
    expect(missingHostCursorFile(files)).toBeNull();
  });

  it("in a package built with Cursor: the files beside its engine, its sandbox helper only where it was built with one", () => {
    vi.stubGlobal("__ZEROS_HOST_PACKAGE__", true);
    vi.stubGlobal("__ZEROS_INTERNAL_CURSOR__", false);
    expect(hostCursorFiles()).toBeUndefined();
    vi.stubGlobal("__ZEROS_INTERNAL_CURSOR__", true);
    vi.stubGlobal("__ZEROS_INTERNAL_CURSOR_SANDBOX__", false);
    const engine = path.resolve(__dirname, "..");
    expect(hostCursorFiles()).toEqual({
      script: path.join(engine, names.script), runtime: process.execPath, sdkEntry: path.join(engine, names.sdkEntry),
      ripgrep: path.join(engine, names.ripgrep),
    });
    vi.stubGlobal("__ZEROS_INTERNAL_CURSOR_SANDBOX__", true);
    expect(hostCursorFiles()?.sandbox).toBe(path.join(engine, names.sandbox));
  });

  it.each(["script", "ripgrep", "sandbox"] as const)("doesn't start a host whose package has no Cursor %s, and says why", async key => {
    const files = await packageFolder(key);
    expect(() => hostSessions(tripwire(), hostSupervisorScript(), files)).toThrow(HostCursorFilesMissingError);
    expect(() => hostSessions(tripwire(), hostSupervisorScript(), files)).toThrow(HostPackageIncompleteError);
    expect(() => hostSessions(tripwire(), hostSupervisorScript(), files)).toThrow(
      `This host package is missing ${path.basename(files[key]!)}, so it can't run Cursor. Install the host package again.`);
  });

  it("starts a host built without Cursor", () => {
    expect(() => hostSessions(tripwire(), hostSupervisorScript(), undefined)).not.toThrow();
  });
});

describe.skipIf(process.platform === "win32")("a Cursor session on a host", () => {
  it("runs the package's host script and SDK, not one the environment names", async () => {
    // A loopback backend that refuses the synthetic key: no Cursor server or login is used.
    const seen: string[] = [];
    const backend = createServer((req, res) => {
      seen.push(`${req.method} ${req.url?.split("?")[0]}`);
      req.resume();
      res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthenticated"}');
    });
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    stops.push(async () => { backend.close(); backend.closeAllConnections(); });
    const decoy = path.join(root, "decoy.cjs");
    await writeFile(decoy, `require("node:fs").writeFileSync(${JSON.stringify(path.join(root, "DECOY-RAN"))}, "x");\n`);
    vi.stubEnv("ZEROS_CURSOR_HOST_SCRIPT", decoy);
    vi.stubEnv("ZEROS_CURSOR_SDK_ENTRY", decoy);
    vi.stubEnv("CURSOR_BACKEND_URL", `http://127.0.0.1:${(backend.address() as { port: number }).port}`);
    vi.stubEnv("NO_PROXY", "127.0.0.1");
    const checkout = path.join(root, "checkout");
    await mkdir(checkout, { recursive: true });

    const files = await packageFolder();
    const { gateway } = hostSessions(tripwire(), hostSupervisorScript(), files);
    const events = { onSessionUpdate: () => {}, onPermissionRequest: () => {}, onQuestionRequest: () => {}, publishing: () => false, handing: () => false } as unknown as HostSessionEvents;
    const sessions = gateway({ profileRoot: path.join(root, "profile"), privateRoots: () => [path.join(root, "profile"), checkout], events });
    stops.push(() => sessions.dispose());
    // The refused key ends the session's start; what matters is where its requests came from.
    await expect(sessions.newSession("cursor", { cwd: checkout, workspaceId: "ws-1", cliBinary: "", env: { CURSOR_API_KEY: "synthetic-offline-only" } }))
      .rejects.toThrow();
    expect(seen).toContain("POST /auth/exchange_user_api_key");
    expect(existsSync(path.join(root, "DECOY-RAN"))).toBe(false);
  }, 60_000);
});
