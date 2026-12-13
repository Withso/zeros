// A real host process for crash tests: it serves a profile exactly as
// `zeros host start` does, and kills itself with SIGKILL at one named point of
// a workspace create. Each point is a TEMP trigger on the connection the
// engine itself writes through, so the process dies between two durable
// writes with everything before them committed and nothing after them.
import { hostServeSteps, serveHost } from "../../serve";

const [root, point] = process.argv.slice(2);

const ENGINE_POINTS: Record<string, string> = {
  // Git made the workspace branch; the journal still says prepared.
  "prepared": "BEFORE UPDATE ON workspace_lifecycle_journal WHEN OLD.phase = 'prepared'",
  // Git added the worktree; the journal still says branch-created.
  "branch-created": "BEFORE UPDATE ON workspace_lifecycle_journal WHEN OLD.phase = 'branch-created'",
  // The checkout is complete; the journal has not reached work-applied.
  "worktree-created": "BEFORE UPDATE ON workspace_lifecycle_journal WHEN OLD.phase = 'worktree-created'",
  // Everything is applied; the engine has not published the workspace.
  "work-applied": "BEFORE DELETE ON workspace_lifecycle_journal WHEN OLD.phase = 'work-applied'",
};
const HOST_POINTS: Record<string, string> = {
  // The engine published the workspace; the host has not bound it.
  "published": "BEFORE INSERT ON remote_workspace_bindings",
  // The host bound the workspace; the receipt is not settled.
  "bound": "BEFORE UPDATE ON remote_receipts WHEN NEW.state <> 'accepted'",
};

async function main() {
  if (!root || !point) throw new Error("usage: host-crash-child <profile> <point>");
  const running = await serveHost(hostServeSteps({ root }));
  const crash = () => {
    process.kill(process.pid, "SIGKILL");
    return null;
  };
  const engine = ENGINE_POINTS[point];
  const host = HOST_POINTS[point];
  if (engine) {
    running.profile.db.function("zeros_test_crash", crash);
    running.profile.db.exec(`CREATE TEMP TRIGGER zeros_test_crash_point ${engine} BEGIN SELECT zeros_test_crash(); END;`);
  } else if (host) {
    running.profile.hostDb.function("zeros_test_crash", crash);
    running.profile.hostDb.exec(`CREATE TEMP TRIGGER zeros_test_crash_point ${host} BEGIN SELECT zeros_test_crash(); END;`);
  } else if (point !== "settled") {
    throw new Error(`unknown crash point ${point}`);
  }
  process.stdout.write(`${JSON.stringify({ ready: true, pid: process.pid, socketPath: running.services.transport.socketPath, ...running.profile.identity })}\n`);
  // Stays up until killed.
  setInterval(() => undefined, 60_000);
}

main().catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
