# Mac 1 Local speed comparison

Use a disposable macOS account with an unlocked login Keychain. Use Terminal in a checkout of the final C commit with full Git history, Node 24, pnpm 10.28.0, Bun 1.4.5 and the normal Zeros Local build prerequisites. The build can download public dependencies. Use AC power in normal power mode. Close other applications and stop builds, sync and other work. Leave the window focused, the display unchanged and the Mac alone. Allow about four hours, including 175 minutes of idle measurements.

```sh
node scripts/internal-release/mac-speed/run.mjs --disposable-mac "$(git rev-parse HEAD)"
```

The command builds committed source in disposable directories. It uses native **Zeros Local**, Bun, the production renderer served on loopback and the existing transcript paint probe. It needs no login or provider credentials. It does not use a signed-in packaged app. Remote access is off. The independent engine uses the usual disposable profile attachment item in the login Keychain. The command removes that item on shutdown.

The report separates default launches at `e9be90df6`, `65352d182` and C from independent-engine launches at `65352d182` and C. It records one excluded warm-up per configuration and six interleaved rounds. Every launch has a fresh synthetic profile. Cold means a new process and profile, with the OS caches left alone. The history templates are generated in revision order from the same rows, with a separate database for each migration set. The transcript timings use rendered frames, without claiming a hardware display timestamp. The memory total sums RSS across unique app and engine PIDs, including descendants. Shared pages may appear in multiple processes.

Each comparison uses the six within-round differences. A direction is reported only when all six agree and the size of the median difference exceeds **all three** of these limits.

- One 60 Hz frame for times or 10 MiB for memory.
- Two percent of the baseline median.
- Three median absolute deviations of the paired differences.

Otherwise the result is **no difference measured**. This is a conservative decision rule, not proof of identical speed. The JSON includes raw timings, warm-ups, medians, minimums, maximums, median absolute deviations and the actual thresholds. Use results only when `ok` and `cleaned` are true. A failed trial ends the comparison rather than mixing sessions. A hard kill or power loss can prevent cleanup.
