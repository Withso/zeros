import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../use-auth", () => ({
  useAuth: () => ({
    startBrowserSignIn: async () => ({ ok: true }),
    cancelPendingOAuth: () => {},
    oauthError: null,
    clearOAuthError: () => {},
    accounts: [],
    switchAccount: async () => {},
  }),
}));

import { LoginScreen } from "../login-screen";

type Node = DefaultTreeAdapterTypes.ChildNode;
const element = (node: Node | undefined): DefaultTreeAdapterTypes.Element | null =>
  node && "tagName" in node ? node : null;

describe("sign-in screen", () => {
  // The window has a hidden title bar; without a drag band the window cannot
  // be moved until the person signs in.
  it("starts with a window drag band, like Settings", () => {
    const root = element(parseFragment(renderToStaticMarkup(createElement(LoginScreen))).childNodes[0]);
    const band = element(root?.childNodes.find((child) => element(child) !== null));
    expect(band?.attrs.some((attr) => attr.name === "data-tauri-drag-region")).toBe(true);
    expect(band?.attrs.find((attr) => attr.name === "class")?.value).toContain("h-10");
  });
});
