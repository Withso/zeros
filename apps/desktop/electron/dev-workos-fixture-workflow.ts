import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { previewControlPlaneBase } from "./dev-workos-auth-policy";

const gateway = "https://internal.zeros.build/dev-workos/v1/organization-workflow";
type Operation = "create" | "invite" | "accept";
type Result = "completed" | "denied" | "unavailable" | "invalid_assignment" | "sign_in_required";
const maxAssignmentBytes = 1024;

export function fixtureWorkflowTarget(channel: string, controlPlane: string) {
  if (channel !== "dev") return null;
  try {
    const base = previewControlPlaneBase(new URL(controlPlane));
    const match = base?.match(/\/p\/zd-([a-z0-9]{8})\/([0-9a-f]{12})$/);
    return match ? { preview: match[1]!, lease: match[2]! } : null;
  } catch {
    return null;
  }
}

async function readAssignment(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) return null;
    const buffer = Buffer.alloc(maxAssignmentBytes + 1);
    const { bytesRead } = await file.read(buffer);
    if (bytesRead === 0 || bytesRead > maxAssignmentBytes) return null;
    const parsed = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as Record<string, unknown> | null;
    if (!parsed || typeof parsed.proof !== "string" || !/^[a-f0-9]{64}$/.test(parsed.proof) ||
        typeof parsed.preview !== "string" || typeof parsed.lease !== "string" ||
        (parsed.fixture !== "a" && parsed.fixture !== "b") ||
        Object.keys(parsed).some(key => !["preview", "lease", "fixture", "proof"].includes(key)))
      return null;
    return { preview: parsed.preview, lease: parsed.lease, fixture: parsed.fixture, proof: parsed.proof };
  } finally {
    await file.close();
  }
}

export async function runDevWorkOSFixtureWorkflow(
  target: NonNullable<ReturnType<typeof fixtureWorkflowTarget>>,
  path: string,
  getAccessToken: () => Promise<string | null>,
  fetcher: typeof fetch = fetch,
): Promise<Result> {
  const assignment = await readAssignment(path).catch(() => null);
  if (!assignment || target.preview !== assignment.preview || target.lease !== assignment.lease)
    return "invalid_assignment";
  const token = await getAccessToken().catch(() => null);
  if (!token) return "sign_in_required";
  const operations: Operation[] = assignment.fixture === "a" ? ["create", "invite"] : ["accept"];
  for (const op of operations) {
    try {
      const response = await fetcher(`${gateway}/${op}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-zeros-preview-id": target.preview,
          "x-zeros-preview-lease": target.lease,
          "x-zeros-fixture-workflow-proof": assignment.proof,
        },
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      await response.body?.cancel();
      if (response.status === 403) return "denied";
      if (response.status !== 204) return "unavailable";
    } catch {
      return "unavailable";
    }
  }
  return "completed";
}
