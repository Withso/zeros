import { expect, it } from "vitest";
import {
  OperationCatalogSchema, REMOTE_BASE_OPERATIONS, REMOTE_EXCLUDED_OPERATIONS, REMOTE_OPERATION_REVISIONS,
} from "@zeros/protocol/remote-operation-catalog";
import { isWorkspaceRead } from "@zeros/protocol/workspace-operations";
import { HostAdapter } from "../adapter";
import { HOST_OPERATION_PARAMS, HOST_READ_PARAMS } from "../operation-params";
import { HOST_FEATURE_OPERATIONS, HOST_OPERATION_REVISIONS, hostOperationCatalog, type HostFeature } from "../operation-catalog";

const served = [...Object.keys(HOST_OPERATION_PARAMS), ...Object.keys(HOST_READ_PARAMS)];
const everything = new Set(Object.keys(HOST_FEATURE_OPERATIONS) as HostFeature[]);

it("still serves everything a client assumes of a host without a catalogue", () => {
  expect(REMOTE_BASE_OPERATIONS.filter(name => !served.includes(name))).toEqual([]);
  expect(REMOTE_EXCLUDED_OPERATIONS.filter(name => served.includes(name))).toEqual([]);
});

it("lists each operation it serves once, at a revision the contract knows, and says what it never will", () => {
  const { operations } = OperationCatalogSchema.parse(hostOperationCatalog(everything));
  expect(operations.filter(row => row.state === "available").map(row => row.operation).sort()).toEqual([...served].sort());
  expect(operations.filter(row => row.state === "unavailable")).toEqual(REMOTE_EXCLUDED_OPERATIONS.map(operation =>
    ({ operation, revision: 1, state: "unavailable", reason: "not-on-this-placement" })));
  for (const { operation, revision } of operations) expect(revision, operation).toBe(HOST_OPERATION_REVISIONS[operation] ?? 1);
});

it("reads what the shared client reads, and changes what it changes", () => {
  expect(Object.keys(HOST_READ_PARAMS).filter(name => isWorkspaceRead(name) === false)).toEqual([]);
  expect(Object.keys(HOST_OPERATION_PARAMS).filter(name => isWorkspaceRead(name) === true)).toEqual([]);
});

it("serves the protocol revision of every implemented operation", () => {
  const revisions: Readonly<Record<string, number>> = REMOTE_OPERATION_REVISIONS;
  const { operations } = OperationCatalogSchema.parse(hostOperationCatalog(everything));
  const announced = Object.fromEntries(operations.filter(row => row.state === "available").map(row => [row.operation, row.revision]));
  expect(announced).toEqual(Object.fromEntries(served.map(name => [name, revisions[name] ?? 1])));
});

it("says which operations this host lacks, and what its owner would turn on", () => {
  const row = (operation: string, features: Set<HostFeature>) => hostOperationCatalog(features).operations.find(entry => entry.operation === operation);
  const without = (feature: HostFeature) => new Set([...everything].filter(name => name !== feature));
  expect(row("git.push", without("publishing"))).toEqual({ operation: "git.push", revision: 2, state: "unavailable", reason: "not-set-up", detail: "github" });
  expect(row("repository.prepare", without("preparation"))).toEqual({
    operation: "repository.prepare", revision: 2, state: "unavailable", reason: "not-set-up", detail: "clone-folder",
  });
  expect(row("PTY_CREATE", without("terminals"))).toEqual({ operation: "PTY_CREATE", revision: 2, state: "unavailable", reason: "not-in-this-version" });
  // Terminals open there, but an app must not ask them to start with a command.
  expect(row("PTY_CREATE", without("terminalCommands"))).toEqual({ operation: "PTY_CREATE", revision: 1, state: "available" });
  expect(row("git.push", everything)).toEqual({ operation: "git.push", revision: 2, state: "available" });
});

it("still offers a sign-in's own terminal on a host that opens no other", () => {
  const catalog = (port: object) => new Map(HostAdapter.prototype.operationCatalog.call({ deps: { port }, offersPreparation: () => false, offersGithub: () => false } as unknown as HostAdapter)
    .operations.map(row => [row.operation, row.state]));
  const signIn = async () => null, terminal = async () => null;
  const login = catalog({ terminal, signIn, terminalsEnabled: false, signInEnabled: true });
  expect(["PTY_CREATE", "PTY_WRITE", "PTY_LIST", "AGENT_SIGN_IN"].map(name => login.get(name))).toEqual(["unavailable", "available", "available", "available"]);
  const neither = catalog({ terminal, signIn, terminalsEnabled: false, signInEnabled: false });
  expect(["PTY_CREATE", "PTY_WRITE", "PTY_LIST", "AGENT_SIGN_IN"].map(name => neither.get(name))).toEqual(Array(4).fill("unavailable"));
});

it("offers enrolled GitHub transfers without a legacy publishing binding", () => {
  const state = (deps: object) => HostAdapter.prototype.operationCatalog.call({
    deps: { port: { changeCheckout: async () => null }, ...deps }, offersPreparation: () => false, offersGithub: () => false,
  } as unknown as HostAdapter).operations.find(row => row.operation === "git.push")?.state;
  expect(state({ access: {} })).toBe("unavailable");
  expect(state({ github: {} })).toBe("unavailable");
  expect(state({ access: {}, github: {} })).toBe("available");
});
