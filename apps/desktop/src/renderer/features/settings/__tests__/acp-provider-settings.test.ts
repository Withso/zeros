// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../../shared/ui/primitives/tooltip";
import {
  ProviderAdvanced,
  ProviderAuthentication,
  ProviderCatalogSettings,
  ProviderKeysDialog,
  ProviderModelsDialog,
  type ProviderModelsDialogProps,
} from "../acp-provider-settings";
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
beforeEach(() => {
  document.body.replaceChildren();
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
});

function render(ui: React.ReactNode) {
  return act(async () =>
    root.render(React.createElement(TooltipProvider, { children: ui })),
  );
}

function button(name: string) {
  const found = [...document.querySelectorAll("button")].find(
    (candidate) =>
      (candidate.getAttribute("aria-label") ??
        candidate.textContent?.trim()) === name,
  );
  if (!found) throw new Error(`Missing button ${name}`);
  return found;
}

function click(element: HTMLElement) {
  return act(async () => element.click());
}

function enter(input: HTMLInputElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const providers = [
  { id: "known", label: "Popular provider", popular: true },
  { id: "other:id", label: "Other provider" },
];
const models = [
  { id: "one/1", label: "Model one", group: "Personal" },
  { id: "two/2", label: "Model two", group: "Team" },
];
describe("ACP provider settings", () => {
  it("uses the controlled auth method, status, account details and actions", async () => {
    const select = vi.fn();
    const refresh = vi.fn();
    const signIn = vi.fn();
    await render(
      React.createElement(ProviderAuthentication, {
        methods: [
          { id: "cli", label: "CLI", description: "Use your CLI account" },
          { id: "key", label: "API key", description: "Use a provider key" },
        ],
        selected: "cli",
        onSelect: select,
        status: "Connected",
        onRefresh: refresh,
        rows: [{ label: "Plan", value: "Personal" }],
        actions: [{ label: "Switch account", onClick: signIn }],
      }),
    );
    const radios =
      document.querySelectorAll<HTMLButtonElement>('[role="radio"]');
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    await click(radios[1]!);
    expect(select).toHaveBeenCalledWith("key");
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
    expect(document.body.textContent).toContain("Connected");
    expect(document.body.textContent).toContain("Personal");
    await click(button("Refresh"));
    await click(button("Switch account"));
    expect(refresh).toHaveBeenCalledOnce();
    expect(signIn).toHaveBeenCalledOnce();
  });

  it("saves or clears the executable override and opens the provider settings file", async () => {
    const save = vi.fn();
    const open = vi.fn();
    const reveal = vi.fn();
    const docs = vi.fn();
    await render(
      React.createElement(ProviderAdvanced, {
        title: "Fixture",
        version: "1.2.3",
        onRefresh: vi.fn(),
        onReveal: reveal,
        onDocs: docs,
        executablePath: "/custom/acp",
        onSavePath: save,
        settingsPath: "/fixtures/settings.json",
        onOpenSettings: open,
      }),
    );
    expect(document.body.textContent).toContain("1.2.3");
    await enter(document.querySelector("input")!, "");
    await click(button("Save path"));
    expect(save).toHaveBeenCalledWith("");
    await click(button("Open in Finder"));
    await click(button("Docs"));
    await click(button("Open in"));
    expect(reveal).toHaveBeenCalledOnce();
    expect(docs).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
  });

  it("shows cold version inspection and disables reveal until there is an executable", async () => {
    const base = {
      title: "Fixture",
      version: null,
      onRefresh: vi.fn(),
      onDocs: vi.fn(),
      executablePath: "",
      onSavePath: vi.fn(),
    };
    await render(
      React.createElement(ProviderAdvanced, { ...base, loading: true }),
    );
    expect(
      document.querySelector('[aria-busy="true"] [data-slot="skeleton"]'),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("Version unavailable");
    expect(button("Open in Finder").disabled).toBe(true);
    expect(button("Refresh").disabled).toBe(false);

    const error = "Couldn’t read the installed version.";
    await render(
      React.createElement(ProviderAdvanced, { ...base, loading: true, error }),
    );
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(error);

    const reveal = vi.fn();
    await render(
      React.createElement(ProviderAdvanced, {
        ...base,
        version: "1.2.3",
        loading: true,
        onReveal: reveal,
      }),
    );
    expect(document.body.textContent).toContain("Installed 1.2.3");
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
    await click(button("Open in Finder"));
    expect(reveal).toHaveBeenCalledOnce();
  });

  it("opens providers and models from their inventory counts", async () => {
    const providers = vi.fn();
    const models = vi.fn();
    await render(
      React.createElement(ProviderCatalogSettings, {
        configuredCount: 0,
        selectedCount: 3,
        onProviders: providers,
        onModels: models,
      }),
    );
    expect(document.body.textContent).toContain("0 configured");
    expect(document.body.textContent).toContain("3 selected");
    await click(button("Add your first provider"));
    await click(button("Configure"));
    expect(providers).toHaveBeenCalledOnce();
    expect(models).toHaveBeenCalledOnce();
  });

  it("finds an unlisted provider and retries a failed key save without echoing the key", async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error("fake-secret"))
      .mockResolvedValue(undefined);
    const close = vi.fn();
    await render(
      React.createElement(ProviderKeysDialog, {
        open: true,
        onOpenChange: close,
        providers,
        onSave: save,
      }),
    );
    expect(document.body.textContent).not.toContain("Other provider");
    await enter(
      document.querySelector<HTMLInputElement>('input[type="search"]')!,
      "OTHER",
    );
    await click(button("Other provider"));
    await enter(
      document.querySelector<HTMLInputElement>('input[type="password"]')!,
      "fake-secret",
    );
    await click(button("Save key"));
    expect(save).toHaveBeenCalledWith("other:id", "fake-secret");
    expect(document.querySelector('[role="alert"]')).toBeTruthy();
    expect(document.body.textContent).not.toContain("fake-secret");
    expect(close).not.toHaveBeenCalled();
    await click(button("Save key"));
    expect(close).toHaveBeenCalledWith(false);
  });

  it("drops the key draft and ignores a previous save settling after reopen", async () => {
    let finish!: () => void;
    const save = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const close = vi.fn();
    const view = (open: boolean) =>
      React.createElement(ProviderKeysDialog, {
        open,
        onOpenChange: close,
        providers,
        onSave: save,
      });
    await render(view(true));
    await click(button("Popular provider"));
    await enter(
      document.querySelector<HTMLInputElement>('input[type="password"]')!,
      "test-key",
    );
    await click(button("Save key"));
    expect(button("Save key").disabled).toBe(true);
    await render(view(false));
    await render(view(true));
    await click(button("Popular provider"));
    expect(
      document.querySelector<HTMLInputElement>('input[type="password"]')!.value,
    ).toBe("");
    await act(async () => finish());
    expect(close).not.toHaveBeenCalled();
  });

  it("groups discovered models, retains filtered selections, and saves exact IDs", async () => {
    const save = vi
      .fn()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue(undefined);
    const close = vi.fn();
    await render(
      React.createElement(ProviderModelsDialog, {
        open: true,
        models,
        selected: ["one/1"],
        onOpenChange: close,
        onSave: save,
      }),
    );
    expect(document.body.textContent).toContain("Personal");
    expect(document.body.textContent).toContain("Team");
    await enter(
      document.querySelector<HTMLInputElement>('input[type="search"]')!,
      "two",
    );
    const boxes = document.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(boxes.length).toBe(1);
    await click(boxes[0]!);
    await click(button("Save models"));
    expect(save).toHaveBeenCalledWith(["one/1", "two/2"]);
    expect(document.querySelector('[role="alert"]')).toBeTruthy();
    expect(close).not.toHaveBeenCalled();
    await click(button("Save models"));
    expect(close).toHaveBeenCalledWith(false);
  });

  it("offers removal only for a configured key, confirms, and submits the exact ID only once", async () => {
    let finish!: () => void;
    const remove = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const close = vi.fn();
    await render(
      React.createElement(ProviderKeysDialog, {
        open: true,
        onOpenChange: close,
        providers: [providers[0]!, { ...providers[1]!, configured: true }],
        onSave: vi.fn(),
        onRemove: remove,
      }),
    );
    await click(button("Popular provider"));
    expect(document.body.textContent).not.toContain("Remove key");
    await click(button("Back"));
    await click(button("Other provider"));
    await click(button("Remove key"));
    expect(remove).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      "Remove the API key for Other provider?",
    );
    expect(document.activeElement).toBe(button("Cancel"));
    await click(button("Cancel"));
    expect(remove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(button("Remove key"));
    await click(button("Remove key"));
    await click(button("Remove key"));
    expect(button("Remove key").disabled).toBe(true);
    await click(button("Remove key"));
    expect(remove).toHaveBeenCalledExactlyOnceWith("other:id");
    await act(async () => finish());
    expect(close).toHaveBeenCalledWith(false);
  });

  it("finishes removal when the controller publishes the new inventory before resolving", async () => {
    let finish!: () => void;
    const remove = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const close = vi.fn();
    const view = (configured: boolean) =>
      render(
        React.createElement(ProviderKeysDialog, {
          open: true,
          onOpenChange: close,
          providers: [{ ...providers[0]!, configured }],
          onSave: vi.fn(),
          onRemove: remove,
        }),
      );
    await view(true);
    await click(button("Popular provider"));
    await click(button("Remove key"));
    await click(button("Remove key"));
    await view(false);
    expect(button("Remove key").getAttribute("aria-busy")).toBe("true");
    await act(async () => finish());
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("allows retrying a failed removal and only offers removal with a handler", async () => {
    const remove = vi
      .fn()
      .mockRejectedValueOnce(new Error("fixture detail"))
      .mockResolvedValue(undefined);
    const close = vi.fn();
    const view = (onRemove?: typeof remove) =>
      render(
        React.createElement(ProviderKeysDialog, {
          open: true,
          onOpenChange: close,
          providers: [{ ...providers[1]!, configured: true }],
          onSave: vi.fn(),
          onRemove,
        }),
      );
    await view();
    await click(button("Other provider"));
    expect(document.body.textContent).not.toContain("Remove key");
    await view(remove);
    await click(button("Remove key"));
    await click(button("Remove key"));
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t remove the API key. Try again.",
    );
    expect(button("Remove key").disabled).toBe(false);
    expect(close).not.toHaveBeenCalled();
    await click(button("Remove key"));
    expect(remove.mock.calls).toEqual([["other:id"], ["other:id"]]);
    expect(close).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("retains confirmed inventory through revalidation and drops it with drafts on a scope switch", async () => {
    const retry = vi.fn();
    const save = vi.fn();
    const personal = JSON.stringify(["alpha", "personal", "local", 1]);
    const team = JSON.stringify(["alpha", "team", "local", 1]);
    const base = {
      open: true,
      onOpenChange: vi.fn(),
      models,
      selected: ["one/1"],
      onSave: save,
      onRetry: retry,
      scopeKey: personal,
    };
    const view = (props: Partial<ProviderModelsDialogProps>) =>
      render(React.createElement(ProviderModelsDialog, { ...base, ...props }));
    await view({ loading: true, models: [] });
    expect(
      document.querySelector(
        "[aria-busy=true] [data-slot=skeleton][aria-hidden=true]",
      ),
    ).toBeTruthy();
    expect(document.body.textContent).not.toContain("No models");
    await view({});
    const boxes = () =>
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
    await click(boxes()[1]!);
    await view({ loading: true, models: [], selected: [] });
    expect(boxes()).toHaveLength(2);
    expect(boxes()[0]!.checked).toBe(true);
    expect(boxes()[1]!.checked).toBe(true);
    expect(document.querySelector("[data-slot=skeleton]")).toBeNull();
    expect(
      document
        .querySelector('[aria-label="Models"]')
        ?.getAttribute("aria-busy"),
    ).not.toBe("true");
    await view({ models: [], error: "Model discovery failed" });
    expect(boxes()).toHaveLength(2);
    expect(document.querySelector("[role=alert]")?.textContent).toBe(
      "Model discovery failed",
    );
    await click(button("Retry"));
    expect(retry).toHaveBeenCalledOnce();
    await view({ scopeKey: team, loading: true, models: [] });
    expect(boxes()).toHaveLength(0);
    expect(document.body.textContent).not.toContain("No models");
    await view({ scopeKey: team, error: "Sign in to list models", models: [] });
    expect(document.body.textContent).toContain("Sign in to list models");
    expect(document.body.textContent).not.toContain("No models");
    await view({ scopeKey: team, selected: [] });
    expect([...boxes()].some((box) => box.checked)).toBe(false);
    await view({ scopeKey: team, models: [], selected: [] });
    expect(document.body.textContent).toContain("No models available");

    await view({ scopeKey: team, loading: true, models: [], selected: [] });
    expect(document.body.textContent).toContain("No models available");
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();

    await view({ loading: true, models: [], selected: [] });
    expect([...boxes()].map((box) => box.checked)).toEqual([true, false]);
    expect(button("Save models").disabled).toBe(true);

    for (const scopeKey of [
      JSON.stringify(["alpha", "personal", "local", 2]),
      JSON.stringify(["beta", "personal", "local", 1]),
      JSON.stringify(["alpha", "team", "cloud", 1]),
    ]) {
      await view({ scopeKey, loading: true, models: [] });
      expect(boxes()).toHaveLength(0);
      expect(
        document.querySelector('[aria-busy="true"] [data-slot="skeleton"]'),
      ).toBeTruthy();
    }
  });

  it("keeps the latest same-key snapshot within a bounded set of scopes", async () => {
    const view = (scopeKey: string, loading = false) =>
      render(
        React.createElement(ProviderModelsDialog, {
          open: true,
          scopeKey,
          models: loading ? [] : models,
          selected: [],
          loading,
          onOpenChange: vi.fn(),
          onSave: vi.fn(),
        }),
      );
    for (let revision = 1; revision <= 9; revision += 1)
      await view(`revision-${revision}`);
    await view("revision-1", true);
    expect(document.querySelector('[data-slot="skeleton"]')).toBeTruthy();
    await view("revision-2", true);
    expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
  });

  it("keeps a discovery error and retry explicit during a cold retry", async () => {
    const onRetry = vi.fn();
    const view = (loading: boolean) =>
      render(
        React.createElement(ProviderModelsDialog, {
          open: true,
          models: [],
          selected: [],
          loading,
          error: "Couldn’t load the models.",
          onOpenChange: vi.fn(),
          onSave: vi.fn(),
          onRetry,
        }),
      );
    await view(false);
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t load the models.",
    );
    await click(button("Retry"));
    expect(onRetry).toHaveBeenCalledOnce();
    await view(true);
    expect(button("Retry").disabled).toBe(true);
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "Couldn’t load the models.",
    );
  });

  it("does not save a draft model that disappeared from refreshed inventory", async () => {
    const save = vi.fn();
    const view = (next: typeof models) =>
      render(
        React.createElement(ProviderModelsDialog, {
          open: true,
          models: next,
          selected: ["one/1"],
          onOpenChange: vi.fn(),
          onSave: save,
        }),
      );
    await view(models);
    await click(
      document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]!,
    );
    expect(button("Save models").disabled).toBe(false);
    await view(models.slice(0, 1));
    expect(button("Save models").disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });
});
