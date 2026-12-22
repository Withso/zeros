import { expect, it } from "vitest";
import { REMOTE_BASE_OPERATIONS, REMOTE_EXCLUDED_OPERATIONS } from "@zeros/protocol/remote-operation-catalog";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../operation-params";

it("still serves everything a client assumes of a host without a catalogue", () => {
  const served = new Set([...Object.keys(HOST_OPERATION_PARAMS), ...Object.keys(HOST_READ_PARAMS)]);
  expect(REMOTE_BASE_OPERATIONS.filter(name => !served.has(name))).toEqual([]);
  expect(REMOTE_EXCLUDED_OPERATIONS.filter(name => served.has(name))).toEqual([]);
});
