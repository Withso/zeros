import { constants } from "node:fs";
import { open, unlink } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fixtureWorkflowTarget } from "./dev-workos-fixture-workflow";
import { askWhileBusy } from "./workos-desktop-account";
import type { WorkOSDesktopSession } from "./workos-desktop-client";

/**
 * Zeros Dev desktops launched with `pnpm electron:dev --env ... --fixture`
 * open already signed in as a preview fixture. The launcher writes a private
 * assignment holding a random proof; the agent registers only its SHA-256
 * challenge with Zeros Internal. At startup a signed-out Dev desktop on that
 * preview presents the proof once and stores the returned WorkOS session
 * through the same verification and storage as a completed AuthKit sign-in.
 */
export const DEV_SESSION_ASSIGNMENT_ENV = "ZEROS_DEV_SESSION_ASSIGNMENT";
const gateway = "https://internal.zeros.build/dev-workos/v1/desktop-session";
const maxAssignmentBytes = 1024;
const maxResponseBytes = 128 * 1024;
const FIXTURES = new Set(["a", "b", "c", "d", "e", "f"]);
const KEYS = ["kind", "preview", "lease", "fixture", "proof"];
/** The agent registers challenges while the copy builds and starts; wait at
 * most as long as a registered challenge lives. */
const DEFAULT_WAIT_MS = 15 * 60_000;
const DEFAULT_INTERVAL_MS = 5_000;

export type DevSessionImportResult =
  | "not_applicable"
  | "invalid_assignment"
  | "signed_in"
  | "completed"
  | "rejected"
  | "expired";

export interface DevSessionImportDeps {
  channel: string;
  controlPlane: () => string;
  assignmentPath: string | null;
  isSignedIn: () => boolean;
  verifySession: (body: unknown) => Promise<WorkOSDesktopSession>;
  resolveAccountId: (accessToken: string) => Promise<string>;
  persistSession: (session: WorkOSDesktopSession & { accountId: string }) => Promise<void>;
  revokeSession: (accessToken: string) => Promise<void>;
  fetcher?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  waitMs?: number;
  intervalMs?: number;
}

/** Read the assignment path once and remove it from this process's
 * environment, so no engine, terminal or agent child inherits it. */
export function takeDevSessionAssignmentPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env[DEV_SESSION_ASSIGNMENT_ENV]?.trim();
  delete env[DEV_SESSION_ASSIGNMENT_ENV];
  return value && isAbsolute(value) ? value : null;
}

/** A regular 0600 file owned by this user, holding exactly the five fields. */
export async function readDevSessionAssignment(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return null;
    const buffer = Buffer.alloc(maxAssignmentBytes + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead === 0 || bytesRead > maxAssignmentBytes) return null;
    const parsed = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) ||
        parsed.kind !== "desktop-session" ||
        typeof parsed.proof !== "string" || !/^[a-f0-9]{64}$/.test(parsed.proof) ||
        typeof parsed.preview !== "string" || !/^[a-z0-9]{8}$/.test(parsed.preview) ||
        typeof parsed.lease !== "string" || !/^[0-9a-f]{12}$/.test(parsed.lease) ||
        typeof parsed.fixture !== "string" || !FIXTURES.has(parsed.fixture) ||
        Object.keys(parsed).length !== KEYS.length || Object.keys(parsed).some(key => !KEYS.includes(key)))
      return null;
    return { preview: parsed.preview, lease: parsed.lease, fixture: parsed.fixture, proof: parsed.proof };
  } finally {
    await file.close();
  }
}

async function boundedJson(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (!response.body || (Number.isFinite(declared) && declared > maxResponseBytes)) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxResponseBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(part.value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    return null;
  }
}

function issuedAccessToken(body: unknown): string | null {
  const value = (body as { access_token?: unknown } | null)?.access_token;
  return typeof value === "string" && value.length > 0 && value.length <= 65_536 ? value : null;
}

/** Exchange this copy's proof for its fixture session, then store it as a
 * completed desktop sign-in. Codes only are logged by the caller. */
export async function importDevWorkOSDesktopSession(deps: DevSessionImportDeps): Promise<DevSessionImportResult> {
  if (deps.channel !== "dev" || !deps.assignmentPath) return "not_applicable";
  let target: ReturnType<typeof fixtureWorkflowTarget> = null;
  try {
    target = fixtureWorkflowTarget(deps.channel, deps.controlPlane());
  } catch {
    target = null;
  }
  if (!target) return "not_applicable";
  const assignment = await readDevSessionAssignment(deps.assignmentPath).catch(() => null);
  if (!assignment || assignment.preview !== target.preview || assignment.lease !== target.lease)
    return "invalid_assignment";

  const fetcher = deps.fetcher ?? fetch;
  const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.waitMs ?? DEFAULT_WAIT_MS);
  const revoke = async (body: unknown) => {
    const token = issuedAccessToken(body);
    if (token) await deps.revokeSession(token).catch(() => undefined);
  };
  for (;;) {
    if (deps.isSignedIn()) return "signed_in";
    let response: Response | null = null;
    try {
      response = await fetcher(gateway, {
        method: "POST",
        headers: {
          "x-zeros-preview-id": target.preview,
          "x-zeros-preview-lease": target.lease,
          "x-zeros-desktop-session-proof": assignment.proof,
        },
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      response = null;
    }
    if (response?.status === 200) {
      // The proof is spent: anything wrong from here on is final.
      const body = await boundedJson(response);
      let session: WorkOSDesktopSession;
      let accountId: string;
      try {
        session = await deps.verifySession(body);
        const { accessToken } = session;
        accountId = await askWhileBusy(() => deps.resolveAccountId(accessToken), { sleep });
      } catch {
        await revoke(body);
        return "rejected";
      }
      // A sign-in that finished meanwhile is never replaced.
      if (deps.isSignedIn()) {
        await revoke(body);
        return "signed_in";
      }
      try {
        await deps.persistSession({ ...session, accountId });
      } catch {
        await revoke(body);
        return "rejected";
      }
      await unlink(deps.assignmentPath).catch(() => undefined);
      return "completed";
    }
    // Not registered yet, gateway not deployed or busy: wait for the agent.
    await response?.body?.cancel().catch(() => undefined);
    if (now() + (deps.intervalMs ?? DEFAULT_INTERVAL_MS) >= deadline) return "expired";
    await sleep(deps.intervalMs ?? DEFAULT_INTERVAL_MS);
  }
}
