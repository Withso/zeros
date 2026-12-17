# Customize Mac checks (16–17 Dec 2026)

Everything here is merged on `main` (PRs 2338–2447). These checks are the parts that only a real Mac can prove.
They decide which Customize frames become "Live" and whether the gateway flag can move to Alpha.

## Safety rules (read first)
1. Build from `origin/main` in **this Conductor workspace's checkout**. Never touch the installed Zeros or Zeros Alpha apps, their data folders (`~/Library/Application Support/com.zeros`, `com.zeros.alpha`), `~/.zeros`, or `~/.zeros-alpha`.
2. Two dev apps, one at a time (they share a checkout lock):
   - `pnpm electron:local`: account-free, its own data under `~/.zeros-local/instances/<slug>` and `com.zeros.local*`. Use for files 1, 3 (This computer part) and 4.
   - `pnpm electron:alpha`: the dev profile (`com.zeros.dev`, `~/.zeros-dev`) against deployed Alpha. Use for file 2 and the Zeros part of file 3. Wait until GitHub's "Release Alpha" run for `e00c28e5c` (or later) has finished, so Alpha's control plane has these PRs.
3. Only use scratch repositories you create under `~/zeros-mac-tests/` (`git init`, one commit). Never add Arun's real repositories to either dev app: the import reads their `.zeros/settings.toml`.
4. Add test servers only under **This computer** or **Myself**. In an organization, add only to a test organization, never to a real team's. Remove everything you added at the end.
5. Never print or paste a secret value, token or key. Never sign out of or remove Arun's real accounts anywhere except inside the dev apps.
6. You can't click in the app unless you have screen control. If you don't, tell Arun one step at a time exactly what to click and what to look at, ask what he sees, and record it. Run every terminal check yourself.
7. Ask Arun before anything that needs his sign-in, a browser approval, or turning Wi-Fi off.

## Order
1. `1-this-computer.md`: notices, Used in per repository, logs and Couldn't start, sign-in edges, accounts, chat toasts (electron:local).
2. `2-organization.md`: offline and signed-out organization Local chats (D91), Zeros sign-out, accounts, cloud toasts (electron:alpha).
3. `3-ask.md`: Off / Ask / Allow for tools (B16).
4. `4-gateway.md`: every Local MCP server through the gateway (B14, B15), flag `mcp_gateway_all`.
5. `5-since-16dec.md`: everything merged 16–17 Dec (composer Tools icon, drawer before connecting, logs, skills warning, members' stricter rules, cloud chat sign-in wait, accounts).

## Report
Write `~/zeros-mac-tests/results.md`: for each numbered check, Pass / Fail / Couldn't run, one line of what you saw, plus a screenshot path for every Fail (`screencapture -x <file>`, or ask Arun for one). Add macOS version, `git rev-parse --short HEAD`, and agent versions (`claude --version`, `codex --version`, ...).
When done, print the whole file in your reply so Arun can copy it back to Claude. Finish with cleanup: quit both dev apps, stop fixture servers, delete test servers and accounts you added, and `rm -rf ~/zeros-mac-tests` only after the report is copied.
