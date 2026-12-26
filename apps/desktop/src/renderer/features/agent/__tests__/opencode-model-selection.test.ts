import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelPill } from "../composer-pills";
import { chatEnvDriftKey, envForChatSettings, modelsForAgent, permissionMenuItems, resolveModelOption } from "../model-catalog";
import { newChatBornDefaults, setDefaultPlanMode } from "../new-chat-defaults";
import { setPermissionPreference } from "../permission-preferences";
import {
  getOpenCodeModelSelection,
  getOpenCodeSelectedModels,
  setOpenCodeModelSelection,
  subscribeOpenCodeModelSelection,
} from "../opencode-model-selection";
import {
  OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT,
  OPEN_CODE_MODEL_SELECTION_PREFIX,
  pruneOpenCodeModelSelections,
} from "../opencode-model-selection-storage";

const scope = vi.hoisted(() => ({ owner: "local" }));
vi.mock("../../settings/settings-navigation", () => ({ openCodeSettingsOwner: () => scope.owner }));
vi.mock("../../team/team-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../team/team-store")>(),
  useActiveOrganization: () => null,
}));

const bigPickle = { value: "opencode/big-pickle", label: "OpenCode / Big Pickle" };
const deepSeek = { value: "opencode/deepseek-v4.1-flash-free", label: "OpenCode / DeepSeek V4.1 Flash Free" };
const organization = JSON.stringify(["member", "organization"]);

beforeEach(() => {
  scope.owner = "local";
  const preferences = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() { return preferences.size; },
    key: (index: number) => [...preferences.keys()][index] ?? null,
    getItem: (key: string) => preferences.get(key) ?? null,
    setItem: (key: string, value: string) => { preferences.set(key, value); },
    removeItem: (key: string) => { preferences.delete(key); },
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("OpenCode model selection", () => {
  it("offers Big Pickle in both Local owners without configured keys", () => {
    for (const owner of ["local", organization]) {
      scope.owner = owner;
      expect(modelsForAgent("opencode", null)).toEqual([bigPickle]);
      const born = newChatBornDefaults("opencode");
      expect(born).toMatchObject({ model: bigPickle.value, lastModeId: "build" });
      expect(envForChatSettings({ agentId: "opencode", initialize: null, ...born })).toMatchObject({
        ZEROS_OPENCODE_MODEL: bigPickle.value,
        ZEROS_PERMISSION_MODE: "build",
        ZEROS_OPENCODE_SELECTED_MODELS: JSON.stringify([bigPickle.value]),
      });
    }
  });

  it("hands Build and Plan to OpenCode as native mode IDs, Plan only where Settings start new chats in it", () => {
    expect(permissionMenuItems("opencode")).toEqual([
      { modeId: "build", label: "Build" },
      { modeId: "plan", label: "Plan" },
    ]);
    setPermissionPreference("opencode", "plan");
    expect(newChatBornDefaults("opencode")).toMatchObject({ lastModeId: "build" });
    setDefaultPlanMode(true);
    const born = newChatBornDefaults("opencode");
    expect(born).toMatchObject({ permissionMode: "plan", lastModeId: "plan" });
    expect(envForChatSettings({ agentId: "opencode", initialize: null, ...born }).ZEROS_PERMISSION_MODE).toBe("plan");
  });

  it("projects fresh selected IDs at admission without changing the running chat's env key", () => {
    const birth = { agentId: "opencode", initialize: null, ...newChatBornDefaults("opencode") };
    const before = envForChatSettings(birth);
    expect(setOpenCodeModelSelection("local", [deepSeek.value], [deepSeek])).toBe(true);
    const after = envForChatSettings(birth);
    expect(after.ZEROS_OPENCODE_SELECTED_MODELS).toBe(JSON.stringify([deepSeek.value]));
    expect(after.ZEROS_OPENCODE_MODEL).toBe(bigPickle.value);
    expect(chatEnvDriftKey(after)).toBe(chatEnvDriftKey(before));
    expect(envForChatSettings({ ...birth, agentId: "codex" })).not.toHaveProperty("ZEROS_OPENCODE_SELECTED_MODELS");
  });

  it("restores exact model IDs and labels when switching Personal to organization Local and back", () => {
    expect(setOpenCodeModelSelection(organization, [deepSeek.value], [deepSeek])).toBe(true);
    const personal = getOpenCodeSelectedModels();
    expect(personal).toEqual([bigPickle]);

    scope.owner = organization;
    expect(getOpenCodeModelSelection(organization)).toEqual([deepSeek.value]);
    expect(modelsForAgent("opencode", null)).toEqual([deepSeek]);
    expect(newChatBornDefaults("opencode").model).toBe(deepSeek.value);

    scope.owner = "local";
    expect(getOpenCodeSelectedModels()).toBe(personal);
    expect(modelsForAgent("opencode", null)).toEqual([bigPickle]);
  });

  it("clears only deleted organization selections for the confirmed account", () => {
    const remaining = JSON.stringify(["member", "remaining"]);
    const otherAccount = JSON.stringify(["other", "organization"]);
    for (const owner of ["local", organization, remaining, otherAccount]) {
      expect(setOpenCodeModelSelection(owner, [deepSeek.value], [deepSeek])).toBe(true);
    }
    pruneOpenCodeModelSelections("member", ["remaining"]);
    expect(getOpenCodeModelSelection(organization)).toEqual([bigPickle.value]);
    for (const owner of ["local", remaining, otherAccount]) {
      expect(getOpenCodeModelSelection(owner)).toEqual([deepSeek.value]);
    }
  });

  it("bounds persisted owners while keeping device Personal and the latest save", () => {
    expect(setOpenCodeModelSelection("local", [deepSeek.value], [deepSeek])).toBe(true);
    for (let index = 0; index < OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT; index++) {
      const owner = JSON.stringify(["member", `organization-${index}`]);
      expect(setOpenCodeModelSelection(owner, [deepSeek.value], [deepSeek])).toBe(true);
    }
    expect(localStorage.length).toBe(OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT);
    expect(getOpenCodeModelSelection("local")).toEqual([deepSeek.value]);
    expect(getOpenCodeModelSelection(JSON.stringify(["member", `organization-${OPEN_CODE_MODEL_SELECTION_OWNER_LIMIT - 1}`]))).toEqual([deepSeek.value]);
  });

  it("uses confirmed live eligibility while retaining the selected label and excluding unchecked models", () => {
    expect(setOpenCodeModelSelection("local", [bigPickle.value], [bigPickle])).toBe(true);
    const initialize = {
      protocolVersion: 1,
      _meta: { modelsAccountScoped: true, models: [{ ...bigPickle, label: "Big Pickle", selectable: true }, deepSeek] },
    };
    expect(modelsForAgent("opencode", initialize)).toEqual([{ ...bigPickle, selectable: true }]);
    expect(resolveModelOption("opencode", deepSeek.value, initialize)).toEqual({ ...deepSeek, selectable: false });
    expect(modelsForAgent("opencode", { ...initialize, _meta: { ...initialize._meta, models: [] } })).toEqual([
      { ...bigPickle, selectable: false },
    ]);
  });

  it("applies a Configure change immediately on an already bound session", () => {
    const initialize = { protocolVersion: 1, _meta: {
      modelsAccountScoped: true, models: [bigPickle, deepSeek], selectedModelIds: [bigPickle.value],
    } };
    expect(modelsForAgent("opencode", initialize)).toEqual([bigPickle]);
    expect(setOpenCodeModelSelection("local", [deepSeek.value], [deepSeek])).toBe(true);
    expect(modelsForAgent("opencode", initialize)).toEqual([deepSeek]);
    expect(resolveModelOption("opencode", bigPickle.value, initialize)).toEqual({ ...bigPickle, selectable: false });
  });

  it("updates subscribed pickers after a local or another window's save", () => {
    const window = new EventTarget();
    vi.stubGlobal("window", window);
    const observed: ReadonlyArray<{ value: string; label: string }>[] = [];
    const stop = subscribeOpenCodeModelSelection(() => observed.push(getOpenCodeSelectedModels()));
    expect(setOpenCodeModelSelection("local", [deepSeek.value], [deepSeek])).toBe(true);
    const key = OPEN_CODE_MODEL_SELECTION_PREFIX + "local";
    localStorage.setItem(key, JSON.stringify([bigPickle]));
    window.dispatchEvent(Object.assign(new Event("storage"), { key }));
    stop();
    setOpenCodeModelSelection("local", []);
    expect(observed).toEqual([[deepSeek], [bigPickle]]);
  });

  it("keeps the current chat and the cross-provider picker reachable after clearing selection", () => {
    expect(setOpenCodeModelSelection("local", [])).toBe(true);
    expect(modelsForAgent("opencode", null)).toEqual([]);
    const pill = renderToStaticMarkup(createElement(ModelPill, {
      agentId: "opencode", initialize: { protocolVersion: 1, _meta: { models: [bigPickle] } },
      value: bigPickle.value, effort: "high", fast: false, onChange: vi.fn(), onConfigure: vi.fn(),
    }));
    expect(pill).toContain("Model: OpenCode / Big Pickle");
  });
});
