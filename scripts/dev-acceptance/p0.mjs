// The two-device chat sync harness measures concurrent edits to one existing chat.
export const p0Budget = Object.freeze({ convergenceMs: 5_000, pushesPerDesktop: 3, writes: 3, settlingMs: 310 });
// The worker batches row-only changes for up to two seconds before writing.
export const p0HistoryGatherMs = 2_000;

export async function checkP0({ desktop, gateway, context, workspace, report, Unverified }) {
  const receipt = { thresholds: p0Budget, measured: { convergenceMs: null, pushes: null, writes: null, stable: null } };
  report.receipts = { ...report.receipts, p0: receipt };
  const observed = await desktop.measureP0(workspace, p0Budget, async chat => {
    // This counter must count durable history writes to the exact chat inside this Dev lease.
    const { organizationId, workspaceId, chatId } = chat;
    try { return await gateway.chatWriteCount?.({ ...context, environment: "dev", organizationId, workspaceId, chatId }); }
    catch { return undefined; }
  });
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const { convergenceMs, pushes, before, after, stable } = observed;
  // A zero baseline cannot separate the initial creation write from the edits.
  const writes = count(before) && before > 0 && count(after) && after >= before ? after - before : null;
  const measured = receipt.measured;
  if (count(convergenceMs)) measured.convergenceMs = convergenceMs;
  if (count(pushes?.a) || count(pushes?.b))
    measured.pushes = { a: count(pushes?.a) ? pushes.a : null, b: count(pushes?.b) ? pushes.b : null };
  measured.writes = writes;
  if (typeof stable === "boolean") measured.stable = stable;
  const convergenceTimedOut = observed.timedOut && count(pushes?.a) && count(pushes?.b);
  if (convergenceTimedOut || measured.convergenceMs > p0Budget.convergenceMs ||
      measured.pushes?.a > p0Budget.pushesPerDesktop || measured.pushes?.b > p0Budget.pushesPerDesktop ||
      writes > p0Budget.writes || stable === false) throw new Error("p0_chat_budget_exceeded");
  if (Object.values(measured).some(value => value === null) || measured.pushes.a === null || measured.pushes.b === null)
    throw new Unverified();
}
