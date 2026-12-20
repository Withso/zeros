import { beforeAll, expect, it } from "vitest";
import { DEVICE_APPROVER_PROOF_CONTEXT, DEVICE_PAIRING_CODE_ALPHABET, DEVICE_PAIRING_LIMITS, DevicePairingCodeSchema, DevicePairingConfirmRequestSchema,
  DEVICE_PAIRING_COMMIT_CONTEXT, DevicePairingIssueRequestSchema, DevicePairingNonceRequestSchema, DevicePairingRedeemRequestSchema, DevicePairingStates,
  deviceApproverProofMessage, devicePairingCommitmentMessage, formatDevicePairingCode, normalizeDevicePairingCode, type DeviceApproverProof } from "./machine-contract.js";
import { DEVICE_COMMANDS_FEATURE, DEVICE_MACHINE_LIMITS, DEVICE_MACHINE_PLATFORMS, DEVICE_MACHINE_PROOF_CONTEXT, DEVICE_MACHINE_SHELLS,
  DeviceMachineChallengeReplySchema, DeviceMachineClaimRequestSchema, DeviceMachineKeySchema, DeviceMachineNameSchema,
  DeviceMachineRegistrationRequestSchema, DeviceMachineSessionRequestSchema, DeviceMachineSignatureSchema, deviceMachineProofMessage,
  type DeviceMachineProof } from "./machine-contract.js";

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown } };
let protocol: Record<string, any>;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("device-commands.ts", root).href);
});
function parity(name: string, value: unknown, valid: boolean) {
  const local = ({ DeviceMachineChallengeReplySchema, DeviceMachineClaimRequestSchema, DeviceMachineKeySchema, DeviceMachineNameSchema, DeviceMachineRegistrationRequestSchema, DeviceMachineSessionRequestSchema,
    DeviceMachineSignatureSchema, DevicePairingCodeSchema, DevicePairingConfirmRequestSchema, DevicePairingIssueRequestSchema,
    DevicePairingNonceRequestSchema, DevicePairingRedeemRequestSchema } as Record<string, Schema>)[name]!;
  const a = local.safeParse(value), b = (protocol[name] as Schema).safeParse(value);
  expect([name, a.success]).toEqual([name, valid]); expect([name, b.success]).toEqual([name, valid]);
  if (valid) expect(a.data).toEqual(b.data);
}
const requestId = "1a1b1c1d-1111-4111-8111-11111111abcd", key = "A".repeat(43), signature = "B".repeat(86);

it("matches the feature, proof context, platforms, shells and limits", () => {
  expect(DEVICE_COMMANDS_FEATURE).toBe(protocol.DEVICE_COMMANDS_FEATURE);
  expect(DEVICE_MACHINE_PROOF_CONTEXT).toBe(protocol.DEVICE_MACHINE_PROOF_CONTEXT);
  expect(DEVICE_MACHINE_PLATFORMS).toEqual(protocol.DEVICE_MACHINE_PLATFORMS);
  expect(DEVICE_MACHINE_SHELLS).toEqual(protocol.DEVICE_MACHINE_SHELLS);
  expect(DEVICE_MACHINE_LIMITS).toEqual(protocol.DEVICE_MACHINE_LIMITS);
});

it("accepts and refuses the same keys, signatures, names and requests", () => {
  for (const [value, valid] of [[key, true], ["A".repeat(42), false], ["A".repeat(44), false], [`${"A".repeat(42)}=`, false], [`${"A".repeat(42)}+`, false]] as const)
    parity("DeviceMachineKeySchema", value, valid);
  for (const [value, valid] of [[signature, true], ["B".repeat(85), false], ["B".repeat(88), false]] as const) parity("DeviceMachineSignatureSchema", value, valid);
  for (const [value, valid] of [["Build box", true], ["", false], [" padded", false], ["tab\there", false], ["del\u007f", false], ["é".repeat(128), true],
    ["x".repeat(129), false]] as const) parity("DeviceMachineNameSchema", value, valid);
  const registration = { requestId, name: "Build box", platform: "linux", shell: "posix", signature };
  parity("DeviceMachineRegistrationRequestSchema", registration, true);
  parity("DeviceMachineRegistrationRequestSchema", { ...registration, requestId: requestId.toUpperCase() }, false);
  parity("DeviceMachineRegistrationRequestSchema", { ...registration, platform: "freebsd" }, false);
  parity("DeviceMachineRegistrationRequestSchema", { ...registration, shell: "cmd" }, false);
  parity("DeviceMachineRegistrationRequestSchema", { ...registration, extra: true }, false);
  parity("DeviceMachineSessionRequestSchema", { requestId, from: "session_old", signature }, true);
  parity("DeviceMachineSessionRequestSchema", { requestId, from: "", signature }, false);
  parity("DeviceMachineSessionRequestSchema", { requestId, from: "x".repeat(513), signature }, false);
  parity("DeviceMachineChallengeReplySchema", { challenge: "c".repeat(43), expiresAt: "2026-12-20T10:00:00.000Z" }, true);
  parity("DeviceMachineChallengeReplySchema", { challenge: "c".repeat(42), expiresAt: "2026-12-20T10:00:00.000Z" }, false);
  parity("DeviceMachineClaimRequestSchema", { decision: "approve", signature }, true);
  parity("DeviceMachineClaimRequestSchema", { decision: "deny", signature }, true);
  parity("DeviceMachineClaimRequestSchema", { decision: "approve" }, false);
  parity("DeviceMachineClaimRequestSchema", { decision: "always", signature }, false);
});

it("builds byte-identical proof messages, so a machine's signature verifies here", () => {
  const proofs: DeviceMachineProof[] = [
    { action: "register", userId: "u", machineId: "m", sessionId: "s", requestId, name: "Büild \"box\"", platform: "win32", shell: "powershell",
      challenge: "c".repeat(43) },
    { action: "claim", userId: "u", machineId: "m", sessionId: "s", deviceId: "d", registrationId: "r", instanceId: "i", requestId, decision: "approve" },
    { action: "session", userId: "u", machineId: "m", from: "old", sessionId: "new", requestId },
  ];
  for (const proof of proofs) expect(Buffer.from(deviceMachineProofMessage(proof))).toEqual(Buffer.from(protocol.deviceMachineProofMessage(proof)));
  // Fields are positional: the same values under another action, or in another order, are other bytes.
  expect(Buffer.from(deviceMachineProofMessage(proofs[2]!)).toString())
    .toBe(JSON.stringify([DEVICE_MACHINE_PROOF_CONTEXT, "session", "u", "m", "old", "new", requestId]));
});

it("matches the pairing constants, code form and requests", () => {
  expect([DEVICE_APPROVER_PROOF_CONTEXT, DEVICE_PAIRING_CODE_ALPHABET, DEVICE_PAIRING_LIMITS, DevicePairingStates])
    .toEqual([protocol.DEVICE_APPROVER_PROOF_CONTEXT, protocol.DEVICE_PAIRING_CODE_ALPHABET, protocol.DEVICE_PAIRING_LIMITS, protocol.DevicePairingStates]);
  expect(new Set(DEVICE_PAIRING_CODE_ALPHABET).size).toBe(32);
  const body = "abcdefghijkmnpqrstuvwxyz23";
  expect(formatDevicePairingCode(body)).toBe("zc-abcde-fghij-kmnpq-rstuv-wxyz23");
  expect(protocol.formatDevicePairingCode(body)).toBe(formatDevicePairingCode(body));
  for (const [typed, expected] of [["zc-abcde-fghij-kmnpq-rstuv-wxyz23", body], ["ZC ABCDE FGHIJ KMNPQ RSTUV WXYZ23", body], [`zc${body}`, body],
    [`zc-${body.slice(1)}`, null], [`zc-${body}2`, null], [`zc-${body.slice(0, 25)}0`, null], [`zc-${body.slice(0, 25)}l`, null], [`zx-${body}`, null],
    [`zc-${body}${"-".repeat(40)}`, null]] as const) {
    expect([typed, normalizeDevicePairingCode(typed)]).toEqual([typed, expected]);
    expect([typed, protocol.normalizeDevicePairingCode(typed)]).toEqual([typed, expected]);
    parity("DevicePairingCodeSchema", typed, expected !== null);
  }
  const approverCommitment = "a".repeat(64);
  parity("DevicePairingIssueRequestSchema", { chatId: "chat", approverKey: key, approverCommitment, signature }, true);
  parity("DevicePairingIssueRequestSchema", { chatId: "chat", approverKey: key, signature }, false);
  parity("DevicePairingIssueRequestSchema", { chatId: "chat", approverKey: key, approverCommitment: "A".repeat(64), signature }, false);
  parity("DevicePairingIssueRequestSchema", { chatId: "a\u0000b", approverKey: key, approverCommitment, signature }, false);
  parity("DevicePairingIssueRequestSchema", { chatId: "x".repeat(257), approverKey: key, approverCommitment, signature }, false);
  parity("DevicePairingNonceRequestSchema", { nonce: key }, true);
  parity("DevicePairingNonceRequestSchema", { nonce: key.slice(1) }, false);
  parity("DevicePairingNonceRequestSchema", { nonce: key, extra: 1 }, false);
  expect(DEVICE_PAIRING_COMMIT_CONTEXT).toBe(protocol.DEVICE_PAIRING_COMMIT_CONTEXT);
  expect(Buffer.from(devicePairingCommitmentMessage(key, key))).toEqual(Buffer.from(protocol.devicePairingCommitmentMessage(key, key)));
  expect(Buffer.from(devicePairingCommitmentMessage(key, key)).toString()).toBe(JSON.stringify(["zeros-device-pairing-commit-v1", key, key]));
  const redeem = { code: "zc-abcde-fghij-kmnpq-rstuv-wxyz23", requestId, machineKey: key, name: "Build box", platform: "linux", shell: "posix",
    hardwareHash: null, machineId: null, signature };
  parity("DevicePairingRedeemRequestSchema", redeem, true);
  parity("DevicePairingRedeemRequestSchema", { ...redeem, machineId: requestId, hardwareHash: "a".repeat(64) }, true);
  parity("DevicePairingRedeemRequestSchema", { ...redeem, hardwareHash: "A".repeat(64) }, false);
  parity("DevicePairingRedeemRequestSchema", { ...redeem, code: "abc-def" }, false);
  parity("DevicePairingRedeemRequestSchema", { ...redeem, machineId: undefined }, false);
  parity("DevicePairingConfirmRequestSchema", { signature }, true);
  parity("DevicePairingConfirmRequestSchema", { signature, extra: 1 }, false);
});

it("builds byte-identical pairing proofs under separate machine and approver contexts", () => {
  const machine: DeviceMachineProof[] = [
    { action: "redeem", userId: "u", sessionId: "s", code: "c", requestId, machineKey: key, name: "n", platform: "linux", shell: "posix", hardwareHash: null, machineId: null },
    { action: "confirm", userId: "u", pairingId: "p", sessionId: "s", approverKey: key, approverNonce: "na", machineNonce: "nm" },
  ];
  for (const proof of machine) expect(Buffer.from(deviceMachineProofMessage(proof))).toEqual(Buffer.from(protocol.deviceMachineProofMessage(proof)));
  const approver: DeviceApproverProof[] = [
    { action: "issue", userId: "u", sessionId: "s", deviceId: "d", workspaceId: "w", chatId: "c", approverKey: key, approverCommitment: "a".repeat(64) },
    { action: "confirm", userId: "u", pairingId: "p", workspaceId: "w", chatId: "c", machineKey: key, approverNonce: "na", machineNonce: "nm" },
  ];
  for (const proof of approver) expect(Buffer.from(deviceApproverProofMessage(proof))).toEqual(Buffer.from(protocol.deviceApproverProofMessage(proof)));
  // A machine confirmation and an approver confirmation never share bytes.
  expect(Buffer.from(deviceMachineProofMessage(machine[1]!)).toString()).toMatch(/^\["zeros-device-machine-v1","confirm"/);
  expect(Buffer.from(deviceApproverProofMessage(approver[1]!)).toString()).toMatch(/^\["zeros-device-approver-v1","confirm"/);
  expect(Buffer.from(deviceMachineProofMessage(machine[0]!)).toString()).toContain(",null,null]");
});
