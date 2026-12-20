# Cloud database cost measurements — 2026-12-07

Status: baseline only; no staged change has shipped. About 40% of busy
transactions are not yet attributed to a route, and the owner of the idle
floor is unproven. Rules and budgets: `agents/zstack/playbooks/cloud-cost.md`.

## Setup

Alpha's control plane runs on a single-node PlanetScale PS-10: 1/8 vCPU,
`max_connections` 25, no replicas. CPU is the primary's pod CPU and the rate
is its commit rate. Pod CPU tracks the commit rate: in Run 8, statements took
about 23 s of the roughly 195 s of CPU used. The rest is per-transaction work:
round trips, BEGIN/COMMIT, WAL, triggers and connection handling.

## Baseline

| Window (UTC) | Clients | CPU avg | Commits/min |
|---|---|---|---|
| 12-06 17:20 → 12-07 03:00 | None | 12.7% (11.3–14.7) | ~23 |
| Run 8 busy hour, 12-07 04:10–05:10 | 2 Macs, 5 cloud agents | 50.7% (p95 66.9) | ~454 |

The busy hour excludes 05:02–05:07, when the platform replaced the only
database instance. Above the floor, five busy agents used about 0.05 vCPU:
about 90 transactions a minute and 0.01 vCPU per busy agent, roughly 6–7 ms
of database CPU per transaction.

Idle is not free. After the run, two idle Macs and their awake VMs made about
90 commits a minute, including the desktop's workspace detail poll (18/min)
and worker environment reloads (14/min).

## Attribution

One instrumented busy minute (04:16:35, about 175 transactions):

| Source | Transactions |
|---|---|
| GitHub Review proxy: checks 28, PR 18, commits 15, reviews 14, inline review 7 | 82 |
| Worker history batch | 29 |
| Environment reload | 10 |
| Direct-read grants | 10 |
| Prompts | 9 |
| History | 6 |
| Auth snapshot | 6 |

- Not instrumented: account-stream rechecks, about 75 a minute while busy.
- Each GitHub Review read runs 6–10 transactions. Opening Review costs about
  37, and one push triggered three full refreshes in 6 s (about 110).
- The account-stream wake cache ran in shadow for the hour: 67–90 hits a
  minute, 0 mismatches.

## Targets

| Milestone | Target |
|---|---|
| Run 9, after stage 1 | Run 8 workload ≤250 commits/min and ≤35% CPU; a 1-Mac, 1-agent hour ≤20%; every route attributed |
| After stage 2 | Per busy agent ≤8 transactions/min at ≤1.5 ms each; idle clients 0 |
| After stage 3 | Per busy agent ≤1 transaction/min |

1. **Stage 1:**
   - a census on every route
   - account-stream wakes on
   - Review reads on the VM
   - 5-minute direct grants
   - push instead of idle polling
   - an environment reload fix
   - one round trip per transaction
   - a per-user cost budget test in CI
2. **Stage 2:**
   - signed tokens checked in memory
   - worker authority from its boot token
   - an authority cache keyed by revision
   - liveness and presence in memory
   - event-driven background jobs
3. **Stage 3:**
   - chat content in object storage with per-turn index rows, behind the
     same history route for desktop, iOS and web
   - live fan-out from memory
   - HA with replicas for lag-tolerant reads
   - partition and archive

Add each later run beside this baseline, including failed runs (principle 16).

## Direct Design grant fixture, 2026-12-17

The PostgreSQL 16 integration run through the workspace grant route measured
one transaction for each mint or renewal after authentication. The workspace,
device and connected-Mac rows stayed unchanged. The assertions live in
`apps/control-plane/src/cloud/workspace-sync/read-grant.integration.test.ts`.
A separate loopback run using the desktop socket, signer and Linux worker
served two reads, one checked write and one conflicting write with one grant
and zero relay frames. The desktop test in `cloud-reads-direct.test.ts`
checks that completed requests cause no idle renewal.

For a continuously busy connection, the 300-second option allows renewal
after 210 seconds, about 0.29 transactions per minute. The short lifetime
allows renewal after 30 seconds, up to two per minute. These estimates exclude
reconnects and the existing authentication and lifecycle costs. Live Boat
latency and production CPU remain unmeasured.

## Direct Design preview fixture, 2026-12-17

The Linux browser harness exercised the production viewer, catalog admission,
direct desktop socket, signed worker grant, checked checkout reads and sandboxed
Chromium. The harness supplied native IPC and a loopback connection in place
of the Boat route. Opening the repository's Design, changing page, selecting
a second frame, toggling zoom and refreshing took six direct requests, one
grant and zero relay frames. The three PNG response envelopes were 198,870,
131,458 and 67,954 JSON characters. Refresh returned the 4,841-character
catalog and a 186-character unchanged reply. Zoom sent no request.

Check the actual pixels as well as the wire count. A linked stylesheet can
load while tokens from the canvas style catalog are missing. The worker
fixture in `design-preview.test.ts` now checks both, component expansion,
dependency invalidation, cancellation, stale identities and unchanged replies.
Run it with `ZEROS_TEST_DESIGN_CHROMIUM=1` on an image with sandboxed Chromium
for the capture check. These observations cover Linux loopback only. They
do not measure a deployed Boat image, desktop RSS or production latency.
