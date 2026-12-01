import { constants, createPublicKey, publicEncrypt } from "node:crypto";
import { expect, it, vi } from "vitest";
import { acceptDev, Unverified } from "../dev-acceptance/run.mjs";

const revision = { branch: "zeros/ab12cd34", commit: "a".repeat(40) };
const id = "te123st4";
const slot = "zd-1", lease = "0123456789ab";
const preview = { id, branch: revision.branch, commit_sha: revision.commit, mode: "standard",
  provisioning_configured: true, railway_slot: slot, lease_generation: "01234567-89ab-4000-8000-000000000000",
  url: `https://dev-api.zeros.build/p/${slot}/${lease}/` };

function scenario() {
  const calls: string[] = [];
  const fixture = { email: "zd-test-1@zeros.build", password: "only-a-synthetic-fixture" };
  const health = vi.fn(async () => ({ ok: true, development: { kind: "preview", id, slot, lease, commit: revision.commit } }));
  const home = vi.fn(async () => {}), cloud = vi.fn(async () => {}), stop = vi.fn(async () => {}), close = vi.fn(async () => {});
  const launch = vi.fn(async (_target: unknown, pair: unknown) => {
    expect(pair).toEqual(fixture);
    return { home, cloud, close: stop };
  });
  const call = vi.fn(async (name: string, args: Record<string, string>, _signal?: AbortSignal) => {
    calls.push(name);
    if (name !== "whoami") expect(args.environment).toBe("dev");
    switch (name) {
      case "whoami":
        return { principal: "private-caller", environments: ["dev"], grants: { dev: [
          "zeros_dev_up", "zeros_dev_status", "zeros_dev_down", "workos_dev_sign_in_credential",
        ] } };
      case "zeros_dev_up":
        expect(args).toMatchObject(revision);
        return preview;
      case "zeros_dev_status":
        expect(args.id).toBe(id);
        return { ...preview, status: "ready" };
      case "workos_dev_sign_in_credential": {
        expect(args.preview_id).toBe(id);
        const key = createPublicKey({ key: Buffer.from(args.public_key!, "base64url"), format: "der", type: "spki" });
        const encrypted_password = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
          Buffer.from(fixture.password)).toString("base64url");
        return { preview_id: id, email: fixture.email, encrypted_password };
      }
      case "zeros_dev_down":
        expect(args.id).toBe(id);
        expect(_signal).toBeUndefined();
        return { ...preview, status: "deleted", receipt: [{ state: "deleted", name: "private-resource" }] };
      default: throw new Error("Unexpected call");
    }
  });
  const connect = async () => ({ call, close });
  return { fixture, calls, call, launch, health, home, cloud, stop, options: { revision, connect, launch, health } };
}

it("verifies the exact preview, decrypts its synthetic fixture, and reports redacted teardown evidence", async () => {
  const s = scenario();
  const report = await acceptDev({ ...s.options, cloudWorkspace: "Cloud fixture", cloudOrganization: "Fixture organization" });
  expect(s.calls).toEqual(["whoami", "zeros_dev_up", "zeros_dev_status", "workos_dev_sign_in_credential", "zeros_dev_down"]);
  expect(s.home).toHaveBeenCalledOnce();
  expect(s.cloud).toHaveBeenCalledWith("Cloud fixture", "Fixture organization");
  expect(s.stop).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "unverified", steps: { home: { status: "passed" }, cloud: { status: "passed" } },
    receipts: { down: { preview_id: id, status: "deleted", deleted: 1 }, sweep: { status: "unverified" } } });
  expect(JSON.stringify(report)).not.toMatch(/private-|synthetic-fixture|zd-test-|internal\.zeros|89ab/);
});

it("rejects a mismatched health lease before sign-in and still tears down", async () => {
  const s = scenario();
  s.health.mockResolvedValue({ ok: true, development: { kind: "preview", id, slot, lease: "ffffffffffff", commit: revision.commit } });
  const report = await acceptDev(s.options);
  expect(s.calls).toEqual(["whoami", "zeros_dev_up", "zeros_dev_status", "zeros_dev_down"]);
  expect(s.launch).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: "failed", steps: { ready: { status: "failed" }, down: { status: "passed" } } });
});

it("reports unavailable Dev access without making an admission request", async () => {
  const s = scenario();
  const report = await acceptDev({ ...s.options, connect: async () => { throw new Unverified(); } });
  expect(s.calls).toEqual([]);
  expect(s.launch).not.toHaveBeenCalled();
  expect(report).toMatchObject({ status: "unverified", steps: { whoami: { status: "unverified" } },
    receipts: { down: { status: "unverified" }, sweep: { status: "unverified" } } });
});

it("refuses a connection with access outside Dev before admitting a preview", async () => {
  const s = scenario();
  const broad = vi.fn(async (name: string, args: Record<string, string>) =>
    ({ ...await s.call(name, args), environments: ["dev", "alpha"] }));
  const report = await acceptDev({ ...s.options, connect: async () => ({ call: broad, close: async () => {} }) });
  expect(s.calls).toEqual(["whoami"]);
  expect(report.steps.whoami.status).toBe("unverified");
});

it("withholds provider errors and still sends down after an interrupted native check", async () => {
  const s = scenario();
  const abort = new AbortController();
  s.home.mockImplementationOnce(async () => {
    abort.abort();
    throw new Error("private-provider-error");
  });
  const report = await acceptDev({ ...s.options, signal: abort.signal });
  expect(s.calls.at(-1)).toBe("zeros_dev_down");
  expect(s.stop).toHaveBeenCalledOnce();
  expect(report).toMatchObject({ status: "failed", steps: { home: { status: "failed" }, down: { status: "passed" } } });
  expect(JSON.stringify(report)).not.toContain("private-provider-error");
});
