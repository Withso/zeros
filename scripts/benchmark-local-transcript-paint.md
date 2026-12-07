# Local transcript paint benchmark profile copies

The benchmark app may write to its profile. Never pass the installed Alpha profile or its live Chromium cache as --data-dir.

Before any performance run, execute `node scripts/verify-transcript-paint-profile-isolation.mjs` from this checkout. It launches only the checkout's Electron binary and a synthetic local page under a disposable HOME, seeds distinct `zeros:ui-state:v1` selections in fixture and channel caches, reads the fixture selection in benchmark mode, and checks that the channel-cache file manifest is byte-identical after Electron exits. It never opens an installed app or a real profile.

The performance harness performs a metadata-only traversal of the supplied copy before launch and refuses symbolic links and hard-linked files. Recreate an independent copy if that guard fails; it does not follow links or read profile contents.

1. Quit Zeros Alpha completely. Record its current userData and sessionData locations from the installed app path diagnostics. Do not infer the active renderer profile when both data and cache locations exist.
2. Make a private copy of the complete Alpha data directory for each workload. The installed Alpha data directory is normally ~/Library/Application Support/com.zeros.alpha. Copy the whole directory, including hidden files, SQLite sidecars, settings, and any electron subdirectory. Keep each destination outside all Zeros data and cache directories.
3. If the recorded sessionData is already <source-data-dir>/electron, that profile was included in the complete data-directory copy. If sessionData is outside that directory (normally ~/Library/Caches/com.zeros.alpha), copy the entire sessionData directory to <private-copy>/electron. Do not copy selected stores, merge two profile directories, or overwrite an existing <private-copy>/electron. Stop if the active source or destination is ambiguous.
4. Make separate A and B copies from the same stopped source state. The app can write to each copy during runs; never reuse either copy as the source for the other build.

Example, after verifying the two source paths and choosing private, local-only destinations:

    ditto --rsrc --extattr "$SOURCE_DATA" "$COPY_A"
    ditto --rsrc --extattr "$SOURCE_DATA" "$COPY_B"

Only when the recorded sessionData is outside SOURCE_DATA:

    test ! -e "$COPY_A/electron" && ditto --rsrc --extattr "$SOURCE_SESSION_DATA" "$COPY_A/electron"
    test ! -e "$COPY_B/electron" && ditto --rsrc --extattr "$SOURCE_SESSION_DATA" "$COPY_B/electron"

Only the `--zeros-transcript-paint-benchmark` launch binds Chromium `sessionData` to `<copy>/electron`; it also verifies the fixture root does not overlap installed data or channel-cache profiles and skips legacy identity migration. Ordinary `ZEROS_DATA_DIR` launches retain their existing session-data behavior. The harness supplies the benchmark switch and override from `--data-dir`; it does not clear the copy. Never launch benchmark mode without a complete private `--data-dir` copy.

Example for A, using the separately built comparison revision and a private copy:

    node scripts/benchmark-local-transcript-paint.mjs \
      --executable "/path/to/Zeros Alpha.app/Contents/MacOS/Zeros Alpha" \
      --data-dir "$COPY_A" \
      --expected-chat-id chat-mx7gt894-ybbs \
      --expected-workspace-id ws_5012c8-vandyke \
      --source-revision INSTRUMENTED_SOURCE_SHA \
      --build-label p13-1363-instrumented \
      --runs 5 \
      --switch-workspace-id ws_95966e-cardinal

For B, use chat-mx7gtyvp-hp1t, workspace ws_95966e-cardinal, a separate copy, and switch to ws_5012c8-vandyke. Do not run the benchmark until the replacement comparison revision is handed off and the Mac owner is cleared to proceed.

## Scroll-back

Add `--scroll-back-step <px per frame>` to also scroll the expected chat from its bottom to its first message after each run's switches, one step per animation frame. Each run reports `scrollBack` (frame times, `topWaitMs` spent at the top waiting for an older page, and `blankFrames` where the viewport centre showed no rendered turn); the summary line reports medians across complete runs. Use `80` (about 4,800 px/s, a fast human scroll) for comparisons and a large step only as a stress test. The chat must hold more than one page (200 messages) to exercise older-history paging.
