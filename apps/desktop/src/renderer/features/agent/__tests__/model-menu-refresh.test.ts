import { readFileSync } from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { isCloudWorkspace } from "../../../platform/bridge/cloud-workspace-key";
import { ComposerConcealedContext, ModelPill } from "../composer-pills";
import * as catalog from "../model-catalog";
import { acpInventoryChoices, advertisedSessionModels, withAccountEfforts } from "../session-config-options";

const menu = vi.hoisted(() => ({ open: (_open: boolean) => {} }));
vi.mock("../agent-model-menu", () => ({ AgentModelMenu: (props: { onOpenChange(open: boolean): void; children: ReactNode }) => {
  menu.open = props.onOpenChange;
  return props.children;
} }));

function modelGroups(context: object) {
  const file = new URL("../agent-model-menu.tsx", import.meta.url);
  const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback = "";
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === "groups" && node.initializer && ts.isCallExpression(node.initializer))
      callback = node.initializer.arguments[0].getText(ast);
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const run = vm.runInNewContext(ts.transpileModule(`(${callback})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    ...catalog, acpInventoryChoices, advertisedSessionModels, withAccountEfforts,
    isEnabled: () => true, isSelectableAgent: () => true, hasSavedDefault: false,
    familyOrder: (family: string) => ["claude", "codex", "cursor"].indexOf(family),
    accountAgent: null, accountModels: null, inventoryAgentId: null, discoveryAvailable: false, liveModel: undefined, offered: undefined, organizationLocal: false, selectedOpenCodeModels: [],
    ...context,
  }) as () => Array<{ agent: { id: string }; models: Array<{ value: string; selectable?: boolean }> }>;
  return run();
}

describe("cloud model menu revalidation", () => {
  it.each(["inactive", "concealed"])("does not start discovery from an %s composer", mode => {
    const refresh = vi.fn();
    renderToStaticMarkup(createElement(ComposerConcealedContext.Provider, { value: mode === "concealed" },
      createElement(ModelPill, { agentId: "codex", initialize: null, value: "gpt-6-luna", effort: "low", fast: false,
        active: mode !== "inactive", onChange: vi.fn(), onConfigure: vi.fn(), onRefreshModels: refresh })));
    menu.open(true);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each(["cloud", "Local Personal", "organization-local"])("builds the Codex group with the right account list while a Claude chat is selected (%s)", placement => {
    const initialize = { protocolVersion: 1, _meta: placement === "cloud"
      ? { cloudModelScope: "cloud/workspace/1", modelsDynamic: true, cloudCodexModels: [{ value: "gpt-6-luna", label: "Luna" }] }
      : { modelsAccountScoped: true, models: [{ value: "claude-haiku-5-5", label: "Haiku" }] } };
    const groups = modelGroups({ initialize, organizationLocal: placement === "organization-local", value: { agentId: "claude" }, registry: [{ id: "codex" }, { id: "claude" }] });
    const sol = groups.find(group => group.agent.id === "codex")?.models.find(model => model.value === "gpt-6.1-sol");
    // Cloud lists only what the paying login shares; Local keeps the curated row.
    expect(sol === undefined).toBe(placement === "cloud");
    if (placement !== "cloud") expect(sol?.selectable).not.toBe(false);
  });

  it.each([{ selected: ["fixture/two"] }, { selected: [] }])("applies committed ACP model selection $selected while discovery is pending", ({ selected }) => {
    const groups = modelGroups({
      initialize: { protocolVersion: 1, _meta: { selectedModelIds: ["fixture/one"] } },
      value: { agentId: "fixture", model: "fixture/one" },
      registry: [{ id: "fixture", managedAcp: true }],
      liveModel: { id: "native-model", currentValue: "fixture/one", options: [
        { name: "One", value: "fixture/one" }, { name: "Two", value: "fixture/two" },
      ] },
      discoveryAvailable: true,
      inventoryAgentId: "fixture", inventoryModels: undefined,
      selectedModelsByAgent: new Map([["fixture", selected]]),
    });
    expect(groups[0].models).toMatchObject([
      { value: "fixture/one", selectable: false },
      ...selected.map(value => ({ value, selectable: true })),
    ]);
  });

  it("carries no description text: no timing note, and a disabled row's reason is only its hover title", () => {
    const source = readFileSync(new URL("../agent-model-menu.tsx", import.meta.url), "utf8");
    expect(source).not.toMatch(/role="note"|apply to the next message|data-model-unavailable-reason/);
    expect(source).toMatch(/title=\{row\.unavailable \? unavailableReason\(row\) : undefined\}/);
  });

  it("requests fresh cached metadata when opened, without waiting or refreshing on close", () => {
    const refresh = vi.fn();
    renderToStaticMarkup(createElement(ModelPill, { agentId: "codex", initialize: null,
      value: "gpt-6-luna", effort: "low", fast: false, onChange: vi.fn(), onConfigure: vi.fn(), onRefreshModels: refresh }));
    expect(refresh).not.toHaveBeenCalled();
    menu.open(true);
    expect(refresh).toHaveBeenCalledOnce();
    menu.open(false);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it.each(["/personal/repo", "/organization/repo", "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222"])("only wires menu discovery for the cloud placement: %s", folder => {
    const file = new URL("../agent-chat.tsx", import.meta.url);
    const ast = ts.createSourceFile(file.pathname, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let expression: string | undefined;
    function visit(node: ts.Node) {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "ModelPill") {
        const prop = node.attributes.properties.find(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText(ast) === "onRefreshModels");
        if (prop && ts.isJsxAttribute(prop) && prop.initializer && ts.isJsxExpression(prop.initializer)) expression = prop.initializer.expression?.getText(ast);
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    const refresh = vi.fn();
    const callback = expression && vm.runInNewContext(expression, { isCloudWorkspace, chatThread: { folder }, session: { refreshModelCatalog: refresh } });
    expect(callback).toBe(isCloudWorkspace(folder) ? refresh : undefined);
  });
});
