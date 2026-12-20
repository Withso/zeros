# Cloud v2 synthetic load

`cloud-v2-load.ts` drives the real control plane against a target Postgres
with simulated workers and Macs. It measures database transactions and CPU
per flow, so you can size the database before real users arrive.

## What runs

- **Control plane.** `apps/control-plane/src/index.ts` runs as a child process
  in role `combined`, on loopback, with Alpha's documented flags
  (`ALPHA_FLAGS` in `lib/server.ts`; values with no record are marked inferred).
- **Workers.** One `HybridTransport` from `apps/cloud-worker` per running
  workspace. It performs the worker's boot sequence, prompt inbox, history
  batches and activity pulses at the shipped cadences (`lib/worker-sim.ts`).
- **Macs.** One per user, with the desktop's launch reads, device
  registration, periodic catalog, snapshot and heartbeat reads, and the
  account stream with topics and reauthentication. A Mac with an open
  workspace also holds a relay WebSocket, renews its read grant, sends
  prompts, makes safety reads and reads `messages.since` (`lib/mac-sim.ts`).
- **Fakes.** Boat, GitHub and WorkOS are faked by one local HTTP server
  (`lib/fakes.ts`). `lib/egress-guard.mjs` is preloaded into the control plane
  and sends `boat.dev`, `api.github.com` and `api.workos.com` to the fakes. It
  routes protected `*.on.boat.dev` hosts to a local proxy and refuses any
  other non-loopback connection except the target database's host. No request
  reaches Boat, GitHub or WorkOS. DNS is not intercepted: lookups for the
  target host, and any the product makes before it connects, still go out.
  The harness process itself is not guarded; its clients dial only loopback
  and the target.
- **Public origin.** The control plane is configured with the origin
  `https://cp.load.test`, the shape production requires. The harness's own
  clients map that origin to loopback, so there are no certificates.
- **One relaxation.** The control plane runs with `NODE_ENV=development`
  (`HARNESS_ONLY` in `lib/server.ts`) so its auth issuer and JWKS can be
  loopback HTTP fakes. `config.ts` then accepts loopback HTTP for its other
  origin and service URLs too, and migrations skip the controlled-downtime
  approval (`--migrate` runs in the harness process, normally without
  `NODE_ENV=production`, so it skips that approval as well). Every
  other check is the shipped one.
- **Seed data.** Users, organizations, sessions, GitHub and agent connections,
  and stopped workspaces are written directly into the target database
  (`lib/seed.ts`).

## Phases

The phases run in this order. Use `--phases` to pick a subset.

1. **empty:** the control plane with no clients. This is the fixed background.
2. **idle:** every Mac is signed in and none has a workspace open.
3. **wake:** busy users open their workspaces, so their workers are delivered
   and connect.
4. **busy:** prompts loop on the busy workspaces. `--wakes-per-min` adds wake
   churn among idle users.

Each phase records the following in the JSON report:

- `pg_stat_database` commit and rollback deltas.
- With `--db-cgroup`, the CPU of a local cgroup.
- Control-plane CPU.
- Per-label transactions from the control plane's own `[database] timing`
  lines. Each phase starts and ends on one of these 60 s reports, so its
  per-flow tallies cover the same window as its commit counts.
- `pg_stat_statements` statements per transaction and top statements, when
  the extension exists and the role can read it. They are before/after
  deltas, never a reset (a reset is cluster-wide), and the harness's own
  observer statements are left out.
- Client latency p50/p99 per route, statuses and errors.

## Target and credentials

- The database URL comes from `LOAD_DATABASE_URL`, or from
  `--database-url-file <path>`. The file must be a regular file, owned by you,
  with mode 0600 or stricter.
- A URL in argv is refused, and the URL is never printed. Error and log lines
  are redacted.
- The URL may carry only `sslmode`, `sslrootcert`, `application_name` and
  `connect_timeout`. node-postgres reads every other parameter into its
  config, so `?host=` or `?hostaddr=` could send a "loopback" URL elsewhere.
- A non-loopback target also needs `--allow-remote`.
- Before it migrates or seeds, the harness refuses a database holding any
  user that is not `load-…@example.test`, since its writes are permanent.
  `--i-know-this-db-is-disposable` overrides that. Do not use it on a
  database anyone else relies on.
- `--migrate` applies the control-plane migrations first. It is needed for an
  empty branch.

```sh
# Local Postgres at roughly PS-10 CPU (a cgroup v2 with cpu.max "12500 100000"):
node --import tsx scripts/load/cloud-v2-load.ts --database-url-file /path/url.env \
  --db-cgroup /sys/fs/cgroup/<group> --users 7 --busy 0.72 --duration 15m --out run.json
```

Use a fresh database for each run: leftover workspaces from earlier runs get
reconciled and add load. The control plane uses up to about 14 connections
from config-default pools, and the observer uses 2.

`node_modules/.bin/tsgo --noEmit -p scripts/load/tsconfig.json` type-checks
the harness with the product modules it imports; the harness test runs it.

## Cleanup

The harness removes its scratch directory and stops the control plane and
fakes on exit. A run killed with SIGKILL can leave `$TMPDIR/cloud-v2-load-*`
behind; remove it. Seeded rows stay in the target: drop the database (local)
or delete the branch. On a shared database there is no row-level undo, which
is why the disposable check exists.

## Options

| Flag | Default | Meaning |
|---|---|---|
| `--users` | 10 | Users, each with one Mac and one workspace |
| `--busy` | 0.5 | Fraction of users whose agents run turns |
| `--duration` | 10m | Busy phase length (empty is capped at 5m, idle at 10m) |
| `--warmup` | 2m | Settle time after Macs launch |
| `--turn` / `--turn-gap` | 4m / 1m | Mean turn length (0.5–1.5×) and pause between turns |
| `--github-token-every` | 15m | Worker GitHub credential request interval (today's hold) |
| `--wakes-per-min` | 0 | Extra wakes per minute during busy |
| `--viewing` | 1 | Fraction of busy users whose busy chat is on screen (the chat cache follows its notices) |
| `--phases` | all | Comma list of `empty,idle,wake,busy` |
| `--pool-max` | unset (6) | The control plane's API pool, to offset a distant target's round trip; label it in results |
| `--db-delay-ms` | 0 | Delay each way between the control plane and a loopback Postgres (a slow link) |
| `--db-cgroup` | unset | cgroup v2 directory of a local Postgres, for its CPU |
| `--database-url-file` | unset | 0600 file holding the URL (otherwise `LOAD_DATABASE_URL`) |
| `--allow-remote` | off | Permit a non-loopback target |
| `--i-know-this-db-is-disposable` | off | Seed and migrate a target holding other users |
| `--migrate` | off | Apply control-plane migrations before seeding |
| `--out` | `cloud-v2-load-report.json` | JSON report path, rewritten after each phase |
| `--label` | run | Name recorded in the report |
| `--keep-timing-lines` | off | Keep the raw `[database] timing` lines in the report |

## Not reproduced

- Boat's VM boot time.
- Real agent CPU and tool output.
- GitHub API latency.
- WorkOS webhooks and the WorkOS event feed. The feed's tick fails against
  the fake and is logged.
- TLS and network round trips between clients and the control plane.
- Browser, Design and terminal traffic. Cloud exposes no Browser; Design and
  terminals talk to the VM directly, not to the control plane, and are left out.

Organizations are single-member with a user GitHub credential, which matches
Alpha's data.
