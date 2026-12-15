// Shared steps for tests that drive the MCP server drawer (Cust-MCP-Drawer):
// its cards are sections named by their title or aria-label, Edit and Remove
// sit in the header's ··· menu, and Used in lists its repositories in a popover.
import { act } from "react";

/** A drawer section by its visible title or its aria-label. */
export function drawerSection(root: ParentNode, title: string): HTMLElement | undefined {
  return [...root.querySelectorAll<HTMLElement>('[role="dialog"] section, section')]
    .find((node) => node.getAttribute("aria-label") === title || node.querySelector("h3")?.firstChild?.textContent === title);
}

/** Opens the header's ··· menu and picks an item, such as Edit or Remove. */
export async function drawerMenu(root: ParentNode, item: string): Promise<void> {
  const trigger = root.querySelector<HTMLButtonElement>("button[aria-label^='More for']")!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await act(async () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === item || node.textContent?.startsWith(`${item} `))!.click());
}

/** Opens Used in and returns its repository boxes. */
export async function openUsedIn(root: ParentNode): Promise<HTMLInputElement[]> {
  // Its own Repositories card, or an admin's first card (Cust-MCP-Roles #1).
  const trigger = (drawerSection(root, "Repositories") ?? drawerSection(root, "Use"))!.querySelector<HTMLButtonElement>("button[aria-label^='Used in']")!;
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => trigger.click());
  return [...document.querySelectorAll<HTMLInputElement>("[data-mcp-used-in] input[type=checkbox]")];
}
