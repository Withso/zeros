// ROUTE: activePage === "automations" (rail item between Bots and Drive)

/** `active`: the page is on screen. Hidden, it stays mounted and reads nothing. */
export function AutomationsPage({ active }: { active: boolean }) {
  return <main aria-label="Automations" data-automations-page={active ? "active" : "hidden"} className="bg-bg1 min-h-0 min-w-0 flex-1" />;
}
