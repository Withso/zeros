let current: readonly string[] = [];

export function publishSidebarOrder(rows: readonly { id: string }[]) {
  const order = rows.map(row => row.id);
  current = order;
  return () => { if (current === order) current = []; };
}

export function sidebarWorkspaceOrder() {
  return current;
}
