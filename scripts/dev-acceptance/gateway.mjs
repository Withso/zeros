import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { Unverified } from "./run.mjs";

const models = Object.freeze({ claude: "claude-haiku-4-5", codex: "gpt-6-luna", cursor: "default" });

// Approval and registration each require their own authorized connection and interactive sign-in.
// Acknowledgement alone never establishes readiness. The desktop must see the selected connections.
export async function confirmRegistration({ id, generation, commit, organizationId, signal }) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Unverified();
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const scope = { environment: "dev", preview_id: id, lease_generation: generation };
    const answer = await terminal.question([
      "An Internal owner must complete zeros_dev_agent_keys_approve for this exact preview.",
      JSON.stringify({ ...scope, commit, organization: organizationId }),
      "The preview creator must then complete zeros_dev_agent_keys_register on this lease.", JSON.stringify(scope),
      "Each operation requires both calls from the same authorized connection, including fixture A sign-in.",
      "Use the Dev acceptance guide. Never paste credentials here. Do not create an owner role without separate owner consent.",
      `Confirm both operations and one test turn each for ${Object.values(models).join(", ")} by typing REGISTERED ${id} or cancel with Enter. `,
    ].join("\n"), { signal: globalThis.AbortSignal.any([signal, globalThis.AbortSignal.timeout(600_000)]) });
    return answer === "REGISTERED " + id;
  } catch { throw new Unverified(); }
  finally { terminal.close(); }
}

function checkReceipt(result, request) {
  if (!result || typeof result !== "object") throw new Unverified();
  for (const key of ["environment", "preview_id", "lease_generation", "fixture", "operation_id", "grant"]) {
    if (Object.hasOwn(result, key) && result[key] !== request[key]) throw new Error("fixture_receipt_mismatch");
  }
}

const owner = ({ id, generation }) => ({ environment: "dev", preview_id: id, lease_generation: generation, fixture: "a" });

export function fixtureGateway(call, confirm = confirmRegistration, pause = wait) {
  return {
    async fullFixtures(_id, issue) {
      return [await issue({ fixture: "a" }), await issue({ fixture: "b" })];
    },
    async grantPro(context) {
      const request = { ...owner(context), grant: "pro", operation_id: randomUUID() };
      const deadline = Date.now() + 720_000;
      while (Date.now() < deadline) {
        await context.current();
        if (Date.now() >= deadline) break;
        const receipt = await call("zeros_dev_grant", request, context.signal);
        checkReceipt(receipt, request);
        if (receipt.preview_id !== context.id || receipt.operation_id !== request.operation_id ||
            receipt.fixture !== request.fixture || receipt.grant !== request.grant) throw new Unverified();
        if (["applied", "unchanged"].includes(receipt.state)) return;
        if (receipt.state !== "running") break;
        const seconds = receipt.retry_after_seconds ?? 1;
        if (seconds !== 1 && seconds !== 15) throw new Unverified();
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await pause(Math.min(seconds * 1000, remaining), undefined, { signal: context.signal });
      }
      throw new Unverified();
    },
    async seedSharedWorkspace(context) {
      const { id, generation, commit, organizationId, title, desktop, current, signal, check } = context;
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(organizationId)) throw new Unverified();
      const tester = await check("github", "assigned_tester_or_fixture_broker_unverified", async () => {
        await current();
        const request = { ...owner(context), tester: "any" };
        const result = await call("zeros_dev_github_assign", request, signal);
        checkReceipt(result, request);
        if (!["assigned", "existing"].includes(result.state) || result.preview_id !== id ||
            result.lease_generation !== generation || result.fixture !== request.fixture || result.released_at !== null ||
            !Number.isSafeInteger(result.tester?.id) || result.tester.id <= 0) throw new Unverified();
        const tester = result.tester.login;
        if (tester !== "zeros-dev-tester-1" && tester !== "zeros-dev-tester-2") throw new Unverified();
        await current();
        if (!await desktop.connectTester(organizationId, tester, id)) throw new Unverified();
        return tester;
      });
      await check("owner_confirmation", "owner_approval_or_registration_unverified", async () => {
        await current();
        if (!await desktop.registrationReady(organizationId)) throw new Unverified();
        if (!await confirm({ id, generation, commit, organizationId, signal })) throw new Unverified();
      });
      await check("models", "provider_connections_or_models_unavailable", async () => {
        await current();
        if (!await desktop.providerReadiness(organizationId, models)) throw new Unverified();
      });
      await current();
      const created = await desktop.createFixture(organizationId, title, tester, randomUUID());
      if (!created || created.repository !== tester + "/zd-fixture-1") throw new Unverified();
      return { ...created, models };
    },
  };
}
