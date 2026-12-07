# Playbook: cloud backend and database cost

Use for any change to the control plane, cloud worker, account stream or relay,
or to a desktop path that reaches them. The goal is tens of thousands of users
on a small database with the same or better UX: never trade freshness,
revocation or recovery for cost. Apply principles 8 and 9.

## Rules

1. The database records durable state changes. Per-request authority,
   liveness, presence and live delivery need no transaction. Use a short-lived
   signed token verified in memory, a cache keyed by revision and invalidated
   by a pushed notice, or in-memory state that is persisted only on a
   transition.
2. Push, don't poll. Clients and VMs learn of changes over the existing
   stream. A reconnect costs one revision check, not a re-read of every list.
   Idle clients and hidden surfaces cause no server work.
3. Workspace data travels directly between Mac and VM: files, Git, diffs,
   terminals, and GitHub/Review reads. The server only mints the grant, which
   the VM verifies. A grant lives about 5 minutes and renews when under 60 s
   remain.
4. Chat:
   - The server is the source of truth. Desktop, iOS and web read one history
     route, whose shape stays the same when storage changes.
   - The VM batches events, and the server appends each batch in one write.
   - Live content fans out from memory to watchers.
   - Clients keep a local copy and catch up by offset.
   - Chat content may move to object storage, with an index in PostgreSQL.
5. Each remaining transaction is one short unit:
   - as few round trips as possible, with the session context sent with the
     first statement
   - security functions evaluated once per statement, not per row
   - no trigger work per row
   - no `SELECT *` of credentials on rechecks
   - prepared plans
6. Background work is driven by events and indexed due-queues. A timer never
   scans at running cadence.
7. Server memory is bounded:
   - one shared LISTEN session per process
   - fixed-size caches
   - no timer per socket
   - pooled connections (PS-10 allows 25)
8. Production runs HA. Replicas serve only reads that tolerate lag, never
   authority, revocation or read-after-write.

## Budgets

| Workload | Budget |
|---|---|
| Busy agent | ≤8 transactions a minute; ≤1 once chat content leaves PostgreSQL |
| Each transaction | ≤1.5 ms of database CPU |
| Idle client or hidden surface | Zero transactions |

A new recurring transaction gets a named budget line, or the change is not
ready. Per-call ceilings live in `apps/control-plane/src/cloud/db-budget.json`,
enforced by `db-budget.integration.test.ts`: a new recurring cloud call adds
its line there, and a saving lowers its ceiling.

## Measure

1. **Before merging.** Price the change through the real HTTP path:
   1. Count transactions and round trips per user action. Use
      `pnpm --dir apps/control-plane measure:db-cost` or an integration test
      that pins the count, as `github-composition.integration.test.ts` and
      `prompt-latency.integration.test.ts` do.
   2. Multiply by calls per busy agent per minute and compare with the
      budget.
2. **Live.** Compare primary CPU and commit rate for a quiet hour and a busy
   hour on the same tier:
   - Report the marginal cost per busy agent above the idle floor, not the raw
     percentage.
   - Insights statement CPU undercounts pod CPU. It ranks statements; it
     doesn't explain the floor.
3. **Attribution.** Attribute every transaction to a route or job
   (`[database] timing`, stream and relay censuses) before claiming a saving.
   Unattributed load stays unverified.

The baseline, attribution and stage targets are in
`agents/zstack/records/cloud-cost-measurements.md`; add each run there.

## Review questions

- Does this add a transaction, poll or recheck per request, notice, event or
  tick? What is its budget line?
- Could a token, a revision cache or a push replace it? Could the Mac or VM
  serve it directly?
- Does an idle or hidden client still cause work?
- Does a replica read tolerate lag and stale authority?
