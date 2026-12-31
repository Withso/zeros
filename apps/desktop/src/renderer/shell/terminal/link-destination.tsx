/** Where a link in a terminal really leads, while it is pointed at: its text can say something else. */
export function LinkDestination({ children }: { children: string }) {
  return (
    <div
      role="status"
      dir="ltr"
      className="bg-bg3 border-border2 text-fg2 text-3xxs pointer-events-none absolute inset-x-2 bottom-2 z-1 max-h-24 overflow-hidden rounded-xl border px-2 py-1 shadow-[var(--shadow-dropdown)] wrap-anywhere"
    >
      {children}
    </div>
  );
}
