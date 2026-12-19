import { beforeAll, expect, it } from "vitest";
import { DEVICE_COMMANDS_FEATURE, DEVICE_MACHINE_LIMITS, DEVICE_MACHINE_PLATFORMS, DEVICE_MACHINE_PROOF_CONTEXT, DEVICE_MACHINE_SHELLS,
  DeviceMachineKeySchema, DeviceMachineNameSchema, DeviceMachineRegistrationRequestSchema, DeviceMachineSessionRequestSchema,
  DeviceMachineSignatureSchema, deviceMachineProofMessage, type DeviceMachineProof } from "./machine-contract.js";

type Schema = { safeParse(value: unknown): { success: boolean; data?: unknown } };
let protocol: Record<string, any>;
beforeAll(async () => {
  const root = new URL(process.env.CLOUD_API_TEST_PROTOCOL_ROOT ?? "../../../../../packages/protocol/src/", import.meta.url);
  protocol = await import(new URL("device-commands.ts", root).href);
});
function parity(name: string, value: unknown, valid: boolean) {
  const local = ({ DeviceMachineKeySchema, DeviceMachineNameSchema, DeviceMachineRegistrationRequestSchema, DeviceMachineSessionRequestSchema,
    DeviceMachineSignatureSchema } as Record<string, Schema>)[name]!;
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
});

it("builds byte-identical proof messages, so a machine's signature verifies here", () => {
  const proofs: DeviceMachineProof[] = [
    { action: "register", userId: "u", machineId: "m", sessionId: "s", requestId, name: "Büild \"box\"", platform: "win32", shell: "powershell" },
    { action: "session", userId: "u", machineId: "m", from: "old", sessionId: "new", requestId },
  ];
  for (const proof of proofs) expect(Buffer.from(deviceMachineProofMessage(proof))).toEqual(Buffer.from(protocol.deviceMachineProofMessage(proof)));
  // Fields are positional: the same values under another action, or in another order, are other bytes.
  expect(Buffer.from(deviceMachineProofMessage(proofs[1]!)).toString())
    .toBe(JSON.stringify([DEVICE_MACHINE_PROOF_CONTEXT, "session", "u", "m", "old", "new", requestId]));
});
