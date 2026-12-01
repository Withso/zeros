// @vitest-environment jsdom
import { act, createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { CLOUD_PLAN_REVIEW_FEATURE } from "@zeros/protocol/cloud-v2-prompts";
import source from "../agent-chat.tsx?raw";

const folder = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const restoredPlanReview = { id: "plan", text: "Implementation plan" };
const visibility = source.match(/const \[dismissedPlanReview, setDismissedPlanReview\][\s\S]+?const parkedPlanReview = [^;]+;/)?.[0];
if (!visibility) throw new Error("Missing the composer parked-plan visibility block");
const review = new Function("useState", "useEffect", "CLOUD_PLAN_REVIEW_FEATURE", ts.transpileModule(
  `return function PlanReview({ session, historyFolder, historyConnection, capabilitiesBridge, restoredPlanReview }) {
    ${visibility}
    return { parkedPlanReview, setDismissedPlanReview };
  };`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText)(useState, useEffect, CLOUD_PLAN_REVIEW_FEATURE) as (input: {
  session: { cwd: string }; historyFolder: string; historyConnection: "connected" | "connecting";
  capabilitiesBridge: { supportsEngineCapability: (feature: string, cwd: string) => boolean };
  restoredPlanReview: typeof restoredPlanReview;
}) => { parkedPlanReview: typeof restoredPlanReview | null; setDismissedPlanReview(id: string): void };

it("shows the parked plan again after reconnecting to a capable worker, while preserving explicit dismissal", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const node = document.createElement("div"), root = createRoot(node);
  let supportsPlan = false;
  const supportsEngineCapability = vi.fn(() => supportsPlan);
  function Composer({ connection }: { connection: "connected" | "connecting" }) {
    const { parkedPlanReview, setDismissedPlanReview } = review({
      session: { cwd: folder }, historyFolder: folder, historyConnection: connection,
      capabilitiesBridge: { supportsEngineCapability }, restoredPlanReview,
    });
    return parkedPlanReview && createElement("button", {
      onClick: () => setDismissedPlanReview(parkedPlanReview.id),
    }, parkedPlanReview.text);
  }
  const render = (connection: "connected" | "connecting") => act(() => root.render(createElement(Composer, { connection })));
  try {
    render("connected");
    expect(supportsEngineCapability).toHaveBeenCalledWith(CLOUD_PLAN_REVIEW_FEATURE, folder);
    expect(node.querySelector("button")).toBeNull();
    render("connecting");
    supportsPlan = true;
    render("connected");
    expect(node.querySelector("button")?.textContent).toBe(restoredPlanReview.text);
    act(() => node.querySelector("button")!.click());
    render("connecting");
    render("connected");
    expect(node.querySelector("button")).toBeNull();
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
