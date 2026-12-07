import { describe, expect, it } from "vitest";
import { CLOUD_V2_HEALABLE_FAILURE_W, CLOUD_V2_RECOVERABLE_FAILURES, cloudV2HealableFailure, cloudV2HealableFailureSql, cloudV2RecoverableFailure } from "./failure-retry.js";

const woke = { state: "failed", error_code: "worker_boot_timeout", running_at: new Date("2026-11-24T16:13:31Z"), boat_sandbox_id: "bx_abc12345",
  checkpoint_object: null } as const;
const backup = "checkpoints/w.tar";

describe("a failed cloud workspace that recovery may start again", () => {
  it("is one that failed for a passing reason while it still holds its machine or a backup", () => {
    expect(cloudV2RecoverableFailure(woke)).toBe(true);
    expect(cloudV2RecoverableFailure({ ...woke, boat_sandbox_id: null, checkpoint_object: backup })).toBe(true);
    for (const code of ["worker_boot_timeout", "worker_runtime_install_failed", "provider_request_failed", "provider_request_timeout",
      "provider_request_unavailable", "provider_rate_limited", "provider_response_invalid", "provider_route_invalid", "provider_loss_unconfirmed",
      "live_connection_unavailable"]) expect(cloudV2RecoverableFailure({ ...woke, error_code: code })).toBe(true);
    expect([...CLOUD_V2_RECOVERABLE_FAILURES].sort()).toEqual(["checkpoint_restore_failed", "live_connection_unavailable", "provider_loss_unconfirmed",
      "provider_rate_limited", "provider_request_failed", "provider_request_timeout", "provider_request_unavailable", "provider_response_invalid",
      "provider_route_invalid", "worker_boot_timeout", "worker_runtime_install_failed"]);
  });

  it("restarts a failed restore only while its checkpoint remains", () => {
    expect(cloudV2RecoverableFailure({ ...woke, error_code: "checkpoint_restore_failed", checkpoint_object: backup })).toBe(true);
    expect(cloudV2RecoverableFailure({ ...woke, error_code: "checkpoint_restore_failed" })).toBe(false);
  });

  it("is never a create that did not finish: its machine may lack the checkout and setup", () => {
    expect(cloudV2RecoverableFailure({ ...woke, running_at: null })).toBe(false);
    expect(cloudV2RecoverableFailure({ ...woke, running_at: null, checkpoint_object: backup })).toBe(false);
    // Activity is not a run: queueing a create's first message sets active_at before any worker starts.
    expect(cloudV2RecoverableFailure({ ...woke, running_at: null, active_at: new Date() } as typeof woke)).toBe(false);
  });

  it("ignores loss evidence, which can describe a machine this workspace has since replaced", () => {
    expect(cloudV2RecoverableFailure({ ...woke, machine_gone_at: new Date(), machine_data_expired_at: new Date() } as typeof woke)).toBe(true);
  });

  it("is never one with nothing left to start, or failed for a reason trying again cannot change", () => {
    expect(cloudV2RecoverableFailure({ ...woke, boat_sandbox_id: null })).toBe(false);
    for (const code of ["sandbox_missing", "github_access_required", "cloud_source_checkout_failed", "cloud_computer_build_required",
      "provider_budget_exhausted", "provider_credential_rejected", "checkpoint_corrupt", "execution_first_boot_failed", null])
      expect(cloudV2RecoverableFailure({ ...woke, error_code: code })).toBe(false);
    for (const state of ["stopped", "running", "starting", "stopping", "deleting"]) expect(cloudV2RecoverableFailure({ ...woke, state })).toBe(false);
  });
});

describe("a checkout that failed", () => {
  const checkout = { ...woke, error_code: "cloud_source_checkout_failed", stopped_at: new Date("2026-11-24T15:00:00Z") };

  it("on a wake is recovered by a person's Start while the machine or a backup remains", () => {
    expect(cloudV2RecoverableFailure(checkout)).toBe(true);
    expect(cloudV2RecoverableFailure({ ...checkout, boat_sandbox_id: null, checkpoint_object: backup })).toBe(true);
    expect(cloudV2RecoverableFailure({ ...checkout, boat_sandbox_id: null })).toBe(false);
  });

  it("on a create that never stopped stays terminal: its machine may never have held the checkout", () => {
    expect(cloudV2RecoverableFailure({ ...checkout, stopped_at: null })).toBe(false);
    expect(cloudV2RecoverableFailure({ ...checkout, stopped_at: null, checkpoint_object: backup })).toBe(false);
  });

  it("is never healed: an unattended wake would only fail the same checkout again", () => {
    expect(cloudV2HealableFailure(checkout)).toBe(false);
    expect(cloudV2HealableFailure({ ...checkout, checkpoint_object: backup })).toBe(false);
  });

  it("does not open GitHub access, which a person has to grant", () => {
    expect(cloudV2RecoverableFailure({ ...checkout, error_code: "github_access_required" })).toBe(false);
  });
});

describe("the heal scan's condition", () => {
  it("is what recovery allows less a checkout that failed", () => {
    for (const code of CLOUD_V2_RECOVERABLE_FAILURES)
      expect(cloudV2HealableFailure({ ...woke, error_code: code, checkpoint_object: backup })).toBe(cloudV2RecoverableFailure({ ...woke, error_code: code, checkpoint_object: backup }));
  });

  it("is the same text for the sweep probe's term as for the scan", () => {
    expect(CLOUD_V2_HEALABLE_FAILURE_W.text).toBe(cloudV2HealableFailureSql("w"));
  });
});
