// Serialized into the isolated Dev renderer. Keep all helpers inside the probe.
module.exports = function inspect(action, value) {
  const { document, KeyboardEvent } = globalThis;
  const visible = element => element.getClientRects().length && !element.closest("[inert]");
  const all = selector => Array.from(document.querySelectorAll(selector)).filter(visible);
  const only = elements => elements.length === 1 ? elements[0] : null;
  const label = element => element.getAttribute("aria-label") || element.textContent.trim();
  const named = name => only(all("button,[role=button],a").filter(element => label(element) === name));
  const click = element => {
    if (!element || element.matches(":disabled,[aria-disabled=true],[data-disabled]")) return false;
    element.click();
    return true;
  };
  const crumbs = () => all("[data-session-switcher] [data-session-crumb]");
  const activeChat = () => only(all('[data-pane-session-bar][data-focused="true"]'))?.dataset.chatId ??
    crumbs().at(-1)?.dataset.sessionCrumb ?? null;
  const menu = trigger => {
    if (!trigger) return null;
    if (trigger.getAttribute("aria-expanded") !== "true") {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      return null;
    }
    return document.getElementById(trigger.getAttribute("aria-controls"));
  };
  const parentMenu = () => menu(crumbs()[0]);
  switch (action) {
    case "click": return click(named(value));
    case "present": return !!named(value);
    case "focus-input": {
      const selectors = { invite: 'input[aria-label="Invite link or code"]', model: "[cmdk-input]" };
      const input = Object.hasOwn(selectors, value) && only(all(selectors[value]));
      if (!input || input.disabled) return false;
      input.focus();
      input.select();
      return document.activeElement === input;
    }
    case "invite-filled": return only(all('input[aria-label="Invite link or code"]'))?.value === value;
    case "model-menu": return all("[cmdk-input]").length === 1 ||
      click(only(all("[data-model-pill-label]").map(element => element.closest("button"))));
    case "pick-model": return click(only(all("[cmdk-item][data-value]").filter(element =>
      element.dataset.value === `${value.provider}:${value.model}` && !element.hasAttribute("data-model-unavailable"))));
    case "select-organization": {
      const trigger = named("Switch organization");
      if (trigger?.textContent.trim() === value && trigger.getAttribute("aria-expanded") !== "true") return true;
      const list = menu(trigger);
      const item = only(Array.from(list?.querySelectorAll("[role=menuitem]") ?? [])
        .filter(element => {
          if (!visible(element)) return false;
          const label = element.cloneNode(true);
          for (const badge of label.querySelectorAll('[aria-hidden="true"]')) badge.remove();
          return label.textContent.trim() === value;
        }));
      click(item);
      // Wait for the switcher itself to show the new owner before opening Home.
      return false;
    }
    case "open-shared": {
      const row = only(all("[data-dashboard-workspace]").filter(item => item.dataset.dashboardWorkspace === value));
      return click(row) ? row.dataset.dashboardWorkspace : null;
    }
    case "open-workspace": {
      const expected = `Open ${value}`;
      const row = only(all("[data-dashboard-workspace]").filter(element =>
        (element.getAttribute("aria-label") === expected ||
          Array.from(element.querySelectorAll("button")).some(button => button.getAttribute("aria-label") === expected)) &&
          element.querySelector('[role="img"][aria-label^="Cloud"]')));
      return click(row) ? row.dataset.dashboardWorkspace : null;
    }
    case "new-chat": return click(parentMenu()?.querySelector("[data-session-new-parent]"));
    case "active-chat": return activeChat();
    case "open-chat": {
      if (activeChat() === value) return true;
      const row = Array.from(parentMenu()?.querySelectorAll("[data-session-row]") ?? [])
        .find(element => visible(element) && element.dataset.sessionRow === value);
      click(row);
      return false;
    }
    case "focus": {
      const editor = only(all('[contenteditable="true"][aria-label="Message"]'));
      if (!editor || editor.textContent.trim()) return false;
      editor.focus();
      return document.activeElement === editor;
    }
    case "reply": return activeChat() === value.chatId && all("[data-agent-message] p, [data-agent-message] code")
      .some(element => element.textContent.trim() === value.marker);
    default: return false;
  }
};
