import { createElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const shown = vi.hoisted(() => [] as Array<{ duration?: number }>);
vi.mock("sonner", () => ({
  Toaster: () => null,
  useSonner: () => ({ toasts: [] }),
  toast: { custom: (_render: unknown, options: { duration?: number }) => shown.push(options), dismiss: () => {} },
}));
vi.mock("@/renderer/shared/ui/native-surface-overlay", () => ({ createNativeSurfaceOverlayIntent: () => () => {} }));

import { toast } from "../elements/toast";

beforeEach(() => { shown.length = 0; });
const times = () => shown.map(({ duration }) => duration);

it("leaves a toast with a button up long enough to press it, whatever its kind", () => {
  const action = { label: "Undo", onClick: () => {} };
  toast("Archived", { action });
  toast.success("Archived", { action });
  toast.error("Couldn't send", { action });
  toast.info("Update ready", { actions: createElement("button") });
  expect(times()).toEqual([8000, 8000, 8000, 8000]);
});

it("keeps the shorter times without a button, and a time that a place sets itself", () => {
  toast("Copied");
  toast.success("Pushed");
  toast.error("Couldn't push");
  toast("Imported", { action: { label: "Undo", onClick: () => {} }, duration: Infinity });
  expect(times()).toEqual([4000, 3000, 6000, Infinity]);
});
