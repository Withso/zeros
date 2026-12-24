import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import { rateLimit } from "../../ratelimit.js";
import { staffOnly } from "../../remote-hosts/staff.js";
import { APPROVALS_ELSEWHERE_FEATURE, DeviceApprovalStatementSchema, DeviceApproverKeyIdSchema } from "./machine-contract.js";
import type { CloudDeviceMachines } from "./machines.js";
import type { CloudLocalCommands } from "./requests.js";
import { WorkspaceCommandAnswerSchema } from "./workspace-contract.js";
import type { CloudWorkspaceCommands } from "./workspace-commands.js";
import { localBody, localDeviceHeaders, localRouteError, localUuid } from "./routes.js";

/**
 * Approving a paired machine's commands (CLOUD_V2_DEVICE_COMMANDS with CLOUD_V2_DEVICE_PAIRING).
 * An approver (the Zeros app, from its own command registration) lists the person's waiting requests and sends a statement
 * signed by its approver key; the machine reads it on its request notice and verifies it itself. The person may revoke an
 * approver key, and a machine reads the revoked keys to remove their pins.
 */
export function createCloudDeviceApprovalRoutes(requests: CloudLocalCommands, machines: CloudDeviceMachines, workspaces?: CloudWorkspaceCommands): Hono {
  const app = new Hono(), listed = "/v1/cloud-v2/device-approvals", decided = "/v1/cloud-v2/workspaces/:id/device-approvals/:requestId";
  const answered = "/v1/cloud-v2/workspaces/:id/command-approvals/:requestId";
  const approvers = "/v1/cloud-v2/device-approvers/:keyId", revocations = "/v1/cloud-v2/machines/:machineId/approver-revocations";
  app.onError(localRouteError);
  for (const prefix of [listed, decided, answered, approvers, revocations]) app.use(prefix, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
    if (c.res.status === 429 && !c.res.headers.has("Retry-After")) c.header("Retry-After", "60");
  }, bodyLimit({ maxSize: 16 * 1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) }));
  const keyId = (value: string | undefined) => {
    const parsed = DeviceApproverKeyIdSchema.safeParse(value);
    if (!parsed.success) throw new HttpError(404, "not_found", "Not found");
    return parsed.data;
  };

  app.get(listed, rateLimit("device-approvals", 120, 60_000), async c => {
    const user = c.get("user"), device = localDeviceHeaders(c)!;
    const reply = await requests.approvals(user, device, (c.req.header("X-Zeros-Client-Features") ?? "").split(",").some(value => value.trim() === APPROVALS_ELSEWHERE_FEATURE));
    const others = await workspaces?.approvals(user, device);
    return c.json({ ...reply, ...(others ? { workspaces: others } : {}) });
  });
  if (workspaces) app.post(answered, rateLimit("command-approval", 60, 60_000), async c => c.json(await workspaces.answer(c.get("user"), localDeviceHeaders(c)!,
    localUuid(c.req.param("id")), localUuid(c.req.param("requestId")), await localBody(c, WorkspaceCommandAnswerSchema))));
  app.post(decided, rateLimit("device-approval", 60, 60_000), async c => c.json(await requests.approve(c.get("user"), localDeviceHeaders(c)!,
    localUuid(c.req.param("id")), localUuid(c.req.param("requestId")), await localBody(c, DeviceApprovalStatementSchema))));
  app.delete(approvers, rateLimit("device-approver-revoke", 30, 60_000), async c => {
    await localBody(c, z.object({}).strict(), true);
    await machines.revokeApprover(c.get("user"), keyId(c.req.param("keyId")));
    return c.body(null, 204);
  });
  app.get(revocations, rateLimit("device-approver-revocations", 60, 60_000), async c =>
    c.json(await machines.revocations(c.get("user"), localUuid(c.req.param("machineId")))));
  return staffOnly(machines.pool, app, [`DELETE ${approvers}`]);
}
