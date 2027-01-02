// ──────────────────────────────────────────────────────────
// Zeros CLI
// ──────────────────────────────────────────────────────────
//
// Usage:
//   npx Zeros serve           — Start the engine
//   npx Zeros serve --port N  — Custom port (channel default otherwise)
//   npx Zeros serve --root .  — Custom project root
//   npx Zeros status          — Check engine health
//   npx Zeros --help          — Show usage
//
// ──────────────────────────────────────────────────────────

import { changeLifetime, draining, lifetimeRequested, prepareSidecarStop, stopped, vaultReceipts } from "./engine/local-lifetime";
import * as path from "node:path";
import { machineCommand, withLastPreview } from "./cli-last-preview";
import { installedDevProfile } from "../shared/installed-dev-profile";
import { findProjectRoot } from "./engine/framework-detector";
import { engineBasePort, ENGINE_PORT_SPAN } from "./engine/runtime";

// ── Serve command ─────────────────────────────────────────

async function runServe(
  cwd: string,
  port: number,
  portStart: number,
  portSpan: number,
  rootOverride?: string,
) {
  const root = rootOverride ? path.resolve(rootOverride) : findProjectRoot(cwd);

  // Safety net: a missing CLI binary, a stray MCP transport reuse, or
  // any other corner case that bubbles past the per-request try/catch
  // used to take the entire engine process down. The dev-script
  // watchdog respawned it 3s later but every in-flight prompt was lost
  // and the UI sat on "Loading…" forever. Log and keep going.
  process.on("uncaughtException", (err) => {
    console.error(
      "[Zeros] uncaughtException:",
      err instanceof Error ? err.stack : err,
    );
  });
  process.on("unhandledRejection", (err) => {
    console.error(
      "[Zeros] unhandledRejection:",
      err instanceof Error
        ? err.stack
        : // A non-Error reason (classically `undefined`, from an event
          // handler passed straight to reject) carries no site at all. Print
          // the type alongside it so the next occurrence is at least
          // searchable rather than a bare "undefined".
          `${typeof err} ${String(err)}`,
    );
  });

  console.log("");
  console.log("  \x1b[36mZeros\x1b[0m  Starting engine...");
  console.log("");

  // Constructors and startup recovery can touch SQLite before the transport binds.
  const { claimProfile, ProfileOwnerError } = await import("./engine/profile-owner");
  const { zerosDataDir } = await import("./engine/db/paths");
  const { openZerosDb } = await import("./engine/db/database");
  // Before anything else: an engine without its data would look like one that has none. The app shows the reason in place of itself.
  let owner: ReturnType<typeof claimProfile> | undefined;
  try {
    owner = claimProfile(zerosDataDir(), "sidecar");
    openZerosDb();
  } catch (error) {
    // Another engine still holds it: nothing is wrong with the data, and the next start finds it free.
    if (error instanceof ProfileOwnerError && error.reason === "busy") throw error;
    const { dataProblemOf, sayDataProblem } = await import("./engine/db/data-problem");
    const problem = dataProblemOf(error, zerosDataDir());
    console.error(`[Zeros] The data can't be opened (${problem.reason}): ${problem.detail}`);
    sayDataProblem(problem);
    owner?.release();
    process.exit(1);
  }
  const { ZerosEngine } = await import("./engine/zeros-engine");
  const engine = new ZerosEngine({ root, port, portStart, portSpan, ownerBootId: owner.bootId });

  let stopping = false;
  let confirm: (() => void) | undefined;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log("\n[Zeros] Shutting down...");
    // Leave enough time to retire owned provider process groups and flush
    // durable state before exiting. A wedged provider round-trip remains
    // bounded; Electron's parent SIGKILL ceiling stays above this cap.
    const clean = await Promise.race([
      engine.stop().then(async () => {
        const { sealZerosDbForRuntimeHandoff } = await import("./engine/db/database");
        if (confirm) owner.verify();
        sealZerosDbForRuntimeHandoff();
        owner.release();
        confirm?.();
        return true;
      }).catch(() => false),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 12_000)),
    ]);
    process.exit(clean ? 0 : 1);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", shutdown);

  let watchLifetime: (() => void) | undefined;
  if (lifetimeRequested() && process.env.ZEROS_CONTROL_FD === "3" && !process.stdin.isTTY) {
    const { writeFileSync } = await import("node:fs");
    const reply = (line: string) => writeFileSync(3, line);
    const receipts = vaultReceipts(reply);
    let asked = false;
    const accept = (line: string) => {
      if (asked) return receipts.accept(line);
      if (line !== changeLifetime || stopping) return;
      asked = true;
      void prepareSidecarStop(engine, reply, () => {
        confirm = () => reply(stopped);
        void shutdown();
        reply(draining);
      }, receipts.confirmed).catch(() => { asked = false; });
    };
    // Subscribe only after the engine has installed its stdin reader, so
    // starting the stream cannot consume credentials ahead of that reader.
    const { createInterface } = await import("node:readline");
    watchLifetime = () => {
      createInterface({ input: process.stdin }).on("line", accept);
      reply('{"type":"engine.lifetimeReady"}\n');
    };
  }

  // A startup step that never settles — a dropped promise, a floating
  // rejection whose reason is not an Error — drains the event loop instead of
  // throwing. Node then exits 0, and the supervisor reports only the useless
  // "engine child exited before binding (code=0)" before retrying into the
  // same wall. beforeExit fires only when the loop is genuinely empty, so
  // reaching it without a started engine is unambiguous: say so, and exit
  // non-zero so the failure is visible as a failure.
  let started = false;
  process.on("beforeExit", () => {
    if (started) return;
    console.error(
      "\n  \x1b[31mZeros engine startup never completed\x1b[0m — nothing is " +
        "keeping the process alive, so a startup step settled neither way. " +
        "Any [Zeros] unhandledRejection above is the cause.\n",
    );
    process.exit(1);
  });
  try {
    await engine.start();
    started = true;
    watchLifetime?.();
    console.log("");
    console.log("  \x1b[2mPress Ctrl+C to stop.\x1b[0m");
    console.log("");
    startMemoryLogger();
  } catch (err) {
    console.error("\n  \x1b[31mFailed to start engine:\x1b[0m", err);
    process.exit(1);
  }
}

/** Log engine RSS + V8 heap every 10 min. The numbers are the engine
 *  process only — sibling Electron / renderer / vite processes are
 *  invisible from here. For a memory investigation, timestamps in engine.log
 *  show whether growth happened here or
 *  elsewhere. Costs ~one console.log per 10 minutes. */
function startMemoryLogger() {
  const fmt = (b: number) => `${(b / 1024 / 1024).toFixed(0)}MB`;
  const tick = () => {
    const m = process.memoryUsage();
    console.log(
      `[Zeros mem] rss=${fmt(m.rss)} heapUsed=${fmt(m.heapUsed)}/${fmt(m.heapTotal)} external=${fmt(m.external)} arrayBuffers=${fmt(m.arrayBuffers)}`,
    );
  };
  tick();
  const id = setInterval(tick, 600_000);
  if (typeof id.unref === "function") id.unref();
}

// ── Status command ────────────────────────────────────────

async function runStatus(port: number) {
  const url = `http://localhost:${port}/health`;

  try {
    const res = await fetch(url);
    const data = await res.json();

    console.log("\n  \x1b[36mZeros\x1b[0m  Engine Status\n");
    console.log(`  Status:       \x1b[32m${data.status}\x1b[0m`);
    console.log(`  Version:      ${data.version}`);
    console.log(`  Connections:  ${data.connections}`);
    if (data.stats) {
      console.log(`  Selectors:    ${data.stats.selectors}`);
      console.log(`  CSS files:    ${data.stats.files}`);
      console.log(`  Tokens:       ${data.stats.tokens}`);
    }
    console.log("");
  } catch {
    console.log(
      "\n  \x1b[33mZeros engine is not running on port " + port + ".\x1b[0m",
    );
    console.log("  Start it with: \x1b[36mnpx Zeros serve\x1b[0m\n");
  }
}

// ── Help ──────────────────────────────────────────────────

function showHelp() {
  console.log(`
  \x1b[36mZeros\x1b[0m — Design tool that runs on your production code

  \x1b[1mUsage:\x1b[0m
    npx Zeros <command> [options]

  \x1b[1mCommands:\x1b[0m
    serve         Start the Zeros engine (design server)
    engine        Manage the independent Local or installed Dev engine
                  engine start|status|stop [--root <dir>]
                  Installed Dev uses the app's profile root
                  Linux without secure storage needs explicit --allow-user-file
    status        Check if the engine is running
    design        Validate, capture or preview an authored Design frame
    local         Coordinate agents in Zeros Local workspaces
    host          Manage the foreground host (start, stop, status, grants)
    login         Sign in to a Zeros Dev preview from a terminal
    agents        List, install, inspect or sign in to a host provider CLI
    whoami        Check the signed-in CLI account
    logout        Revoke the current CLI session
    connect       Pair this computer with a Cloud chat's zc- code, serve its commands, or mirror a Dev Cloud workspace with --cloud
    machine       Show or forget this computer's pairing (status, forget)
    devices       List controllers paired with a host profile
    disconnect    Revoke a paired controller or stop a Dev Cloud mirror
    computer      Use Mac apps from an agent chat (open, shot, click, type)
    browser       Drive the chat's Zeros browser (open, read, click, type)

  \x1b[1mServe Options:\x1b[0m
    --port <n>        Channel footprint base (stable 24193; alpha 24213; dev 24293)
    --port-start <n>  First bridge port to try (default: --port)
    --port-span <n>   Consecutive bridge ports to try (default: ${ENGINE_PORT_SPAN})
    --root <dir>      Project root directory (default: auto-detect)

  \x1b[1mExamples:\x1b[0m
    npx Zeros serve
    npx Zeros serve --port 3001
    npx Zeros status
`);
}

// ── Main ──────────────────────────────────────────────────

const args = process.argv.slice(2);
const command = args[0];

if (!command || command === "--help" || command === "-h") {
  showHelp();
  process.exit(0);
}

function getFlag(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
}

if (command === "mac-relay" && installedDevProfile() && process.connected) {
  void import("./engine/host/mac-relay-worker").then(({ runMacRelay }) => runMacRelay())
    .then(() => process.exit(0), () => process.exit(1));
} else if (command === "serve" || command === "engine") {
  // Without a channel, serve would open and upgrade the released app's profile.
  if (installedDevProfile()) process.env.ZEROS_CHANNEL ??= "dev";
  const port = getFlag("--port")
    ? parseInt(getFlag("--port")!, 10)
    : engineBasePort();
  const portStart = getFlag("--port-start")
    ? parseInt(getFlag("--port-start")!, 10)
    : port;
  const portSpan = getFlag("--port-span")
    ? parseInt(getFlag("--port-span")!, 10)
    : ENGINE_PORT_SPAN;
  const root = getFlag("--root");
  const start = command === "engine"
    ? import("./engine/profile-launcher").then(({ runProfileCommand, resolveProfileRoot }) => runProfileCommand(args[1], {
        root: resolveProfileRoot(root, () => findProjectRoot(process.cwd())), port, portStart, portSpan,
        allowUserFile: args.includes("--allow-user-file"), recoverBoot: getFlag("--owner-boot"),
      }))
    : runServe(process.cwd(), port, portStart, portSpan, root);
  void start.catch((reason: unknown) => {
    const error = reason instanceof Error && reason.name === "ProfileUpgradeError"
      ? reason.message
      : command !== "engine"
        ? "Could not start the engine. Check whether the profile already has an owner."
        : args[1] === "stop"
          ? "Engine shutdown unconfirmed. Reconnect the matching Local desktop, finish pending saves and retry."
          : "Local engine unavailable. Check the checkout, profile owner, version and secure storage.";
    console.error(error);
    process.exit(1);
  });
} else if (command === "design") {
  void import("./engine/design/verification-cli").then(({ runDesignVerificationCli }) =>
    runDesignVerificationCli(args.slice(1)),
  ).then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Design verification failed.");
    process.exitCode = 1;
  });
} else if (command === "local") {
  void import("./engine/local-orchestration/cli").then(({ runLocalCli }) =>
    runLocalCli(args.slice(1)),
  ).then((code) => { process.exitCode = code; }).catch(() => {
    console.error("Local CLI could not start. Reopen this chat in the current Zeros app.");
    process.exitCode = 1;
  });
} else if (command === "agents" || (command === "host" && args[1] === "doctor")) {
  void import("./engine/host/agent-cli").then(({ agentCli, hostDoctor }) =>
    command === "agents" ? agentCli(args.slice(1)) : hostDoctor(args.slice(2)))
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error("Host provider command unavailable."); process.exitCode = 1; });
} else if (command === "login" || command === "whoami" || command === "logout") {
  void import("./cli-account").then(({ runCliAccount }) => withLastPreview(args, runCliAccount))
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error("Account command failed."); process.exitCode = 1; });
} else if (machineCommand(args)) {
  void import("./cli-device").then(({ runMachineCli }) => withLastPreview(args, runMachineCli))
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error("Machine command failed."); process.exitCode = 1; });
} else if ((command === "connect" || command === "disconnect") && args[1] === "--cloud") {
  void import("./cli-cloud").then(({ runCloudCli }) => withLastPreview(args, runCloudCli))
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error("Cloud connection unavailable."); process.exitCode = 1; });
} else if (command === "connect" || command === "devices" || command === "disconnect") {
  void import("./engine/host/cli").then(({ runDeviceCli }) => runDeviceCli(args))
    .then(code => { process.exitCode = code; })
    .catch(() => { console.error("Device command failed."); process.exitCode = 1; });
} else if (command === "host") {
  void import("./engine/host/cli").then(({ runHostCli }) =>
    runHostCli(args.slice(1)),
  ).then((code) => { process.exitCode = code; }).catch(() => {
    console.error("zeros host could not start.");
    process.exitCode = 1;
  });
} else if (command === "computer" || command === "browser") {
  void import("./engine/agent-control/control-cli").then(({ runControlCli }) =>
    runControlCli(command, args.slice(1)),
  ).then((code) => { process.exitCode = code; }).catch(() => {
    console.error(`zeros ${command} could not start. Reopen this chat in the current Zeros app.`);
    process.exitCode = 1;
  });
} else if (command === "status") {
  const port = getFlag("--port")
    ? parseInt(getFlag("--port")!, 10)
    : engineBasePort();
  runStatus(port);
} else {
  console.log(`\n  \x1b[31mUnknown command:\x1b[0m ${command}\n`);
  showHelp();
  process.exit(1);
}
