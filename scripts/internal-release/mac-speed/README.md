# Mac 1 Local speed comparison

Use a disposable macOS account with an unlocked login Keychain. In a checkout of the final C commit with full Git history, use Node 24, pnpm 10.28.0, Bun 1.4.5 and the normal Zeros Local build prerequisites. No test account or provider credentials are needed.

Build the three exact revisions first. This step can download public dependencies. It prints one JSON line with the directory in `session` when successful.

```sh
node scripts/internal-release/mac-speed/run.mjs --disposable-mac build "$(git rev-parse HEAD)"
```

Use AC power in normal power mode. Close other apps and stop builds, sync and other work. Replace the example directory with the value of `session`. Keep the test window focused and the screen configuration unchanged.

```sh
node scripts/internal-release/mac-speed/run.mjs --disposable-mac measure /private/tmp/zspeed-XXXXXX
```

The measurement step consumes the build directory, closes each app and engine, and removes the disposable profiles, attachment keys and builds. To discard a build before measuring, use `clean` in place of `measure`. A hard kill, power loss or stuck cleanup can leave files behind. Check `cleaned` in the JSON result.

## What the numbers cover

Each checkout runs its native **Zeros Local** Electron app, Bun engine and production renderer assets on loopback. The app is signed out with remote access off. The command writes an invented history directly into an isolated database, plus its starting navigation and quit preference. Each revision builds or reuses a template keyed by its migrations. A fresh process and profile use a copy of that template for each launch. The OS file caches remain intact. Times end at the renderer's frame, before any hardware display delay.

One warm-up per build is recorded and excluded. Five rounds of the defaults at `e9be90df6`, `65352d182` and C alternate builds. A and C also run three times each with the independent engine enabled. These results are reported separately. Every measured launch records the time to a usable window, opening the 2,500-entry chat from the header menu, ten such switches and resident memory after 60 idle seconds. The final default round also records memory at five minutes, one descriptive point per build. Process counts include descendants, each PID once. Shared memory can be counted by more than one process.

Chat choices run from the mouse press on the row to the first frame showing both the newest message and a usable writing field. The report separates the first long chat, eight new short chats, the return to the landing chat and the return to the long chat. In a Mac comparison, about two thirds of the old switch time passed before the press while Playwright waited to click the row, so only `legacyOpenMs` and `legacySwitchMs` retain the old clock through authoritative confirmation.

Idle time totals 33 minutes. Measurements stop by minute 43 to reserve cleanup time. The command reports at 45 minutes even if cleanup stalls. A partial report contains completed samples, any in-progress readings and the list of missing trials. Use comparisons only for a complete run with `ok` and `cleaned` true.

Each metric reports its median, minimum, maximum and median absolute deviation (MAD). A difference is reported only when every within-round difference points the same way and their median magnitude exceeds all of the following.

- One 60 Hz frame for times or 10 MiB for memory
- Two percent of the earlier median
- Three times the MAD of the paired differences
- Half the range of the paired differences

Otherwise the result says **no difference measured**. No extra rounds are added.
